#include "LiveView.h"
#include "../browser/BrowserHost.h"

#include <d3d11.h>
#include <dxgi1_2.h>
#include <dwmapi.h>
#include <shlwapi.h>
#include <wincodec.h>
#include <wincrypt.h>
#include <wrl.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>

#include <algorithm>
#include <vector>

#pragma comment(lib, "d3d11.lib")

using Microsoft::WRL::ComPtr;
namespace capture = winrt::Windows::Graphics::Capture;
namespace directx = winrt::Windows::Graphics::DirectX;
using winrt::Windows::Data::Json::JsonObject;
using winrt::Windows::Data::Json::JsonValueType;

namespace ZaalisLive {
namespace {

constexpr UINT kWindowFrameMs = 100;    // about 10 pictures a second
constexpr UINT kBrowserFrameMs = 300;
constexpr UINT kMaxWidth = 960;

PostCallback g_post;
UINT_PTR g_timer = 0;
std::wstring g_target;                  // blender | maya | houdini | browser
int g_id = 0;                           // echoed with each frame
bool g_browserBusy = false;

HWND g_source = nullptr;
ComPtr<ID3D11Device> g_device;
ComPtr<ID3D11DeviceContext> g_context;
directx::Direct3D11::IDirect3DDevice g_winrtDevice{ nullptr };
capture::Direct3D11CaptureFramePool g_pool{ nullptr };
capture::GraphicsCaptureSession g_session{ nullptr };
winrt::Windows::Graphics::SizeInt32 g_size{};
ComPtr<IWICImagingFactory> g_wic;

// ----- Which window -------------------------------------------------------------
bool Matches(const std::wstring& target, std::wstring exe)
{
    std::transform(exe.begin(), exe.end(), exe.begin(), ::towlower);
    if (target == L"blender") return exe == L"blender.exe";
    if (target == L"maya") return exe == L"maya.exe";
    if (target == L"houdini")
        return exe == L"houdini.exe" || exe == L"houdinifx.exe" || exe == L"houdinicore.exe" ||
               exe == L"hindie.exe" || exe == L"happrentice.exe";
    return false;
}

struct Search { std::wstring target; HWND best = nullptr; long long area = 0; };

BOOL CALLBACK Consider(HWND hwnd, LPARAM param)
{
    auto* search = reinterpret_cast<Search*>(param);
    if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return TRUE;
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return TRUE;
    RECT rc{};
    if (!GetWindowRect(hwnd, &rc)) return TRUE;
    const long long area = (long long)(rc.right - rc.left) * (rc.bottom - rc.top);
    if (area <= search->area || rc.right - rc.left < 320 || rc.bottom - rc.top < 240) return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return TRUE;
    wchar_t path[MAX_PATH] = {};
    DWORD length = MAX_PATH;
    if (QueryFullProcessImageNameW(process, 0, path, &length) && Matches(search->target, PathFindFileNameW(path))) {
        search->best = hwnd;
        search->area = area;
    }
    CloseHandle(process);
    return TRUE;
}

HWND FindTarget(const std::wstring& target)
{
    Search search{ target };
    EnumWindows(Consider, reinterpret_cast<LPARAM>(&search));
    return search.best;
}

// ----- Capture ------------------------------------------------------------------
void CloseCapture()
{
    try { if (g_session) g_session.Close(); } catch (...) {}
    try { if (g_pool) g_pool.Close(); } catch (...) {}
    g_session = nullptr;
    g_pool = nullptr;
    g_source = nullptr;
    g_size = {};
}

bool EnsureDevice()
{
    if (g_winrtDevice) return true;
    const D3D_DRIVER_TYPE drivers[] = { D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP };
    for (auto driver : drivers) {
        if (SUCCEEDED(D3D11CreateDevice(nullptr, driver, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                nullptr, 0, D3D11_SDK_VERSION, &g_device, nullptr, &g_context))) break;
    }
    if (!g_device) return false;
    ComPtr<IDXGIDevice> dxgi;
    if (FAILED(g_device.As(&dxgi))) return false;
    winrt::com_ptr<::IInspectable> inspectable;
    if (FAILED(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), inspectable.put()))) return false;
    g_winrtDevice = inspectable.as<directx::Direct3D11::IDirect3DDevice>();
    return true;
}

bool StartCapture(HWND source)
{
    CloseCapture();
    if (!capture::GraphicsCaptureSession::IsSupported() || !EnsureDevice()) return false;
    auto interop = winrt::get_activation_factory<capture::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
    capture::GraphicsCaptureItem item{ nullptr };
    if (FAILED(interop->CreateForWindow(source, winrt::guid_of<capture::GraphicsCaptureItem>(), winrt::put_abi(item)))) return false;
    g_size = item.Size();
    g_pool = capture::Direct3D11CaptureFramePool::CreateFreeThreaded(
        g_winrtDevice, directx::DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, g_size);
    g_session = g_pool.CreateCaptureSession(item);
    // No yellow frame around the window, and no mouse pointer in the picture.
    // Both are absent from older Windows versions, which keep their default.
    using winrt::Windows::Foundation::Metadata::ApiInformation;
    const auto type = L"Windows.Graphics.Capture.GraphicsCaptureSession";
    try { if (ApiInformation::IsPropertyPresent(type, L"IsBorderRequired")) g_session.IsBorderRequired(false); } catch (...) {}
    try { if (ApiInformation::IsPropertyPresent(type, L"IsCursorCaptureEnabled")) g_session.IsCursorCaptureEnabled(false); } catch (...) {}
    g_session.StartCapture();
    g_source = source;
    return true;
}

// ----- Encoding -----------------------------------------------------------------
std::wstring Base64(const BYTE* data, DWORD size)
{
    DWORD chars = 0;
    if (!CryptBinaryToStringW(data, size, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, nullptr, &chars)) return L"";
    std::wstring out(chars, L'\0');
    CryptBinaryToStringW(data, size, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, &out[0], &chars);
    out.resize(chars);
    return out;
}

// Scales a picture down to kMaxWidth, writes it as JPEG and sends it.
void SendPicture(IWICBitmapSource* source)
{
    UINT width = 0, height = 0;
    if (!g_post || FAILED(source->GetSize(&width, &height)) || !width || !height) return;
    ComPtr<IWICBitmapSource> picture = source;
    if (width > kMaxWidth) {
        ComPtr<IWICBitmapScaler> scaler;
        const UINT scaled = std::max(1u, (UINT)((unsigned long long)height * kMaxWidth / width));
        if (FAILED(g_wic->CreateBitmapScaler(&scaler)) ||
            FAILED(scaler->Initialize(source, kMaxWidth, scaled, WICBitmapInterpolationModeFant))) return;
        picture = scaler;
        width = kMaxWidth;
        height = scaled;
    }
    ComPtr<IWICFormatConverter> converter;
    if (FAILED(g_wic->CreateFormatConverter(&converter)) ||
        FAILED(converter->Initialize(picture.Get(), GUID_WICPixelFormat24bppBGR, WICBitmapDitherTypeNone,
            nullptr, 0, WICBitmapPaletteTypeCustom))) return;

    ComPtr<IStream> stream;
    ComPtr<IWICBitmapEncoder> encoder;
    ComPtr<IWICBitmapFrameEncode> frame;
    ComPtr<IPropertyBag2> options;
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)) ||
        FAILED(g_wic->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder)) ||
        FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache)) ||
        FAILED(encoder->CreateNewFrame(&frame, &options))) return;
    PROPBAG2 quality{};
    quality.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
    VARIANT value{};
    value.vt = VT_R4;
    value.fltVal = 0.72f;
    options->Write(1, &quality, &value);
    WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
    if (FAILED(frame->Initialize(options.Get())) || FAILED(frame->SetSize(width, height)) ||
        FAILED(frame->SetPixelFormat(&format)) || FAILED(frame->WriteSource(converter.Get(), nullptr)) ||
        FAILED(frame->Commit()) || FAILED(encoder->Commit())) return;

    STATSTG stat{};
    HGLOBAL memory = nullptr;
    if (FAILED(stream->Stat(&stat, STATFLAG_NONAME)) || FAILED(GetHGlobalFromStream(stream.Get(), &memory))) return;
    const BYTE* bytes = static_cast<const BYTE*>(GlobalLock(memory));
    if (!bytes) return;
    const std::wstring data = Base64(bytes, (DWORD)stat.cbSize.QuadPart);
    GlobalUnlock(memory);
    g_post(L"{\"type\":\"liveFrame\",\"id\":" + std::to_wstring(g_id) + L",\"data\":\"" + data + L"\"}");
}

void SendWindowFrame()
{
    if (g_source && (!IsWindow(g_source) || IsIconic(g_source))) CloseCapture();
    if (!g_source) {
        // The application may still be starting: look again once a second.
        static ULONGLONG lastSearch = 0;
        const ULONGLONG now = GetTickCount64();
        if (now - lastSearch < 1000) return;
        lastSearch = now;
        const HWND found = FindTarget(g_target);
        if (!found || !StartCapture(found)) return;
    }
    // Only the newest frame matters; an unchanged window produces none.
    capture::Direct3D11CaptureFrame frame{ nullptr };
    for (auto next = g_pool.TryGetNextFrame(); next; next = g_pool.TryGetNextFrame()) {
        if (frame) frame.Close();
        frame = next;
    }
    if (!frame) return;
    const auto content = frame.ContentSize();
    auto access = frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
    ComPtr<ID3D11Texture2D> texture;
    if (FAILED(access->GetInterface(IID_PPV_ARGS(&texture)))) return;
    D3D11_TEXTURE2D_DESC description{};
    texture->GetDesc(&description);
    const UINT width = std::min<UINT>(description.Width, std::max(0, content.Width));
    const UINT height = std::min<UINT>(description.Height, std::max(0, content.Height));
    description.Usage = D3D11_USAGE_STAGING;
    description.BindFlags = 0;
    description.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    description.MiscFlags = 0;
    ComPtr<ID3D11Texture2D> staging;
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (width && height && SUCCEEDED(g_device->CreateTexture2D(&description, nullptr, &staging))) {
        g_context->CopyResource(staging.Get(), texture.Get());
        if (SUCCEEDED(g_context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
            ComPtr<IWICBitmap> bitmap;
            if (SUCCEEDED(g_wic->CreateBitmapFromMemory(width, height, GUID_WICPixelFormat32bppBGR, mapped.RowPitch,
                    mapped.RowPitch * height, static_cast<BYTE*>(mapped.pData), &bitmap)))
                SendPicture(bitmap.Get());
            g_context->Unmap(staging.Get(), 0);
        }
    }
    frame.Close();
    // A resized window needs buffers of its new size.
    if (content.Width > 0 && content.Height > 0 && (content.Width != g_size.Width || content.Height != g_size.Height)) {
        g_size = content;
        g_pool.Recreate(g_winrtDevice, directx::DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, g_size);
    }
}

void SendBrowserFrame()
{
    if (g_browserBusy) return;
    const int id = g_id;
    g_browserBusy = ZaalisBrowser::CapturePage([id](IStream* jpeg) {
        g_browserBusy = false;
        if (!jpeg || id != g_id || g_target != L"browser") return;
        LARGE_INTEGER start{};
        jpeg->Seek(start, STREAM_SEEK_SET, nullptr);
        ComPtr<IWICBitmapDecoder> decoder;
        ComPtr<IWICBitmapFrameDecode> picture;
        if (SUCCEEDED(g_wic->CreateDecoderFromStream(jpeg, nullptr, WICDecodeMetadataCacheOnDemand, &decoder)) &&
            SUCCEEDED(decoder->GetFrame(0, &picture)))
            SendPicture(picture.Get());
    });
}

void CALLBACK Tick(HWND, UINT, UINT_PTR, DWORD)
{
    try {
        if (g_target == L"browser") SendBrowserFrame();
        else if (!g_target.empty()) SendWindowFrame();
    } catch (...) {
        CloseCapture();
    }
}

void Stop()
{
    if (g_timer) KillTimer(nullptr, g_timer);
    g_timer = 0;
    if (g_target == L"browser") ZaalisBrowser::EndCapturePage();
    g_target.clear();
    g_browserBusy = false;
    CloseCapture();
}

void Start(const std::wstring& target, int id)
{
    g_id = id;
    if (g_timer && g_target == target) {
        // Same window, new listener: restart the capture so it gets a picture
        // even if nothing is moving.
        CloseCapture();
        return;
    }
    Stop();
    if (!g_wic && FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&g_wic)))) return;
    g_target = target;
    g_timer = SetTimer(nullptr, 0, target == L"browser" ? kBrowserFrameMs : kWindowFrameMs, Tick);
}

} // namespace

void Initialize(PostCallback post) { g_post = std::move(post); }

bool Dispatch(const std::wstring& json)
{
    if (json.size() > 512) return false;
    try {
        const JsonObject message = JsonObject::Parse(json);
        if (message.GetNamedString(L"type", L"") != L"liveView") return false;
        const std::wstring action{ message.GetNamedString(L"action", L"") };
        const std::wstring target{ message.GetNamedString(L"target", L"") };
        const int id = (int)message.GetNamedNumber(L"id", 0);
        if (action == L"start" && (target == L"blender" || target == L"maya" || target == L"houdini" || target == L"browser"))
            Start(target, id);
        else if (action == L"stop" && id == g_id)
            Stop();
        return true;
    } catch (...) { return false; }
}

void Shutdown()
{
    g_post = nullptr;
    Stop();
}

} // namespace ZaalisLive
