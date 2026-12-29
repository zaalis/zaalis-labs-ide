// =====================================================================
//  zaalis IDE — native Windows shell (C++ + WebView2)
//  - Launches the bundled Node server (zaalis-server.exe) in a Job Object
//    so it is killed automatically when this app closes (even on crash).
//  - Waits for the server to be ready, then shows the UI in a WebView2.
// =====================================================================
#define WIN32_LEAN_AND_MEAN   // prevent windows.h from pulling in winsock 1
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <dwmapi.h>
#include <shlobj.h>
#include <wrl.h>
#include "WebView2.h"
#include <string>
#include "browser/BrowserHost.h"
#include "server/ServerHost.h"
#include "live/LiveView.h"
#include "AppShortcuts.h"

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "dwmapi.lib")

#ifndef DWMWA_USE_IMMERSIVE_DARK_MODE
#define DWMWA_USE_IMMERSIVE_DARK_MODE 20
#endif
#ifndef DWMWA_CAPTION_COLOR
#define DWMWA_CAPTION_COLOR 35
#endif
#ifndef DWMWA_TEXT_COLOR
#define DWMWA_TEXT_COLOR 36
#endif

using namespace Microsoft::WRL;

// The port asked for at launch: it names this copy of the app, even when the
// server had to move to another one.
static int g_basePort = 3000;
static const wchar_t* WINDOW_TITLE = L"zaalis IDE";

static ComPtr<ICoreWebView2Controller> g_controller;
static ComPtr<ICoreWebView2>           g_webview;
static ComPtr<ICoreWebView2Environment> g_environment;
static ComPtr<ICoreWebView2Controller> g_editorController;
static ComPtr<ICoreWebView2> g_editorView;
static HWND g_editor = nullptr;
static HWND g_main = nullptr;
static std::wstring g_editorRequest;
static UINT                            g_showMessage = 0;      // "show yourself", from a second launch
static const wchar_t* WINDOW_CLASS = L"zaalisWindow";
static const wchar_t* PORT_PROP    = L"zaalisPort";

static void ReportNativeCapabilities() {
    if (g_webview) g_webview->PostWebMessageAsJson(
        L"{\"type\":\"nativeCapabilities\",\"browser\":true,\"browserEngine\":\"zaalis-webview2\"}");
}

static bool IsAppSource(const std::wstring& source) {
    const std::wstring& url = ZaalisServer::AppUrl();
    return source == url || source.rfind(url + L"/", 0) == 0;
}

// Folder containing this executable.
static std::wstring ExeDir() {
    wchar_t buf[MAX_PATH];
    GetModuleFileNameW(nullptr, buf, MAX_PATH);
    std::wstring p(buf);
    size_t pos = p.find_last_of(L"\\/");
    return (pos == std::wstring::npos) ? L"." : p.substr(0, pos);
}

// Stable per-user WebView2 profile folder (%LOCALAPPDATA%\zaalis\WebView2).
// Without an explicit folder, WebView2 stores cookies/localStorage next to the
// exe, which is wiped on every update — logging the user out each time.
static std::wstring WebViewDataDir() {
    std::wstring dir;
    PWSTR localAppData = nullptr;
    wchar_t root[MAX_PATH] = {};
    if (GetEnvironmentVariableW(L"ZAALIS_WEBVIEW_DATA_ROOT", root, MAX_PATH)) {
        dir = root;
    } else if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &localAppData))) {
        dir = localAppData;
        CoTaskMemFree(localAppData);
    } else {
        dir = ExeDir();
    }
    dir += L"\\zaalis\\WebView2";
    SHCreateDirectoryExW(nullptr, dir.c_str(), nullptr);
    return dir;
}

static void ShowMain() {
    if (!g_main) return;
    ShowWindow(g_main, IsIconic(g_main) ? SW_RESTORE : SW_SHOW);
    SetForegroundWindow(g_main);
}

// One app per port. Two of them would share the first one's server, and closing
// the first would leave the second one's window dead. Returns false when a
// running app was shown instead.
static bool BecomeOnlyInstance() {
    const std::wstring suffix = std::to_wstring(g_basePort);
    g_showMessage = RegisterWindowMessageW((L"zaalis.show." + suffix).c_str());
    // Held until the process ends.
    const HANDLE mutex = CreateMutexW(nullptr, FALSE, (L"Local\\zaalis.app." + suffix).c_str());
    if (!mutex) return true;
    for (int waited = 0; waited < 25000; waited += 100) {
        const DWORD state = WaitForSingleObject(mutex, 100);
        if (state == WAIT_OBJECT_0 || state == WAIT_ABANDONED) return true;
        // Still starting or already closing: no window yet, keep waiting.
        HWND window = nullptr;
        while ((window = FindWindowExW(nullptr, window, WINDOW_CLASS, nullptr)) != nullptr) {
            if (GetPropW(window, PORT_PROP) != reinterpret_cast<HANDLE>(static_cast<INT_PTR>(g_basePort))) continue;
            DWORD pid = 0;
            GetWindowThreadProcessId(window, &pid);
            AllowSetForegroundWindow(pid);
            PostMessageW(window, g_showMessage, 0, 0);
            return false;
        }
    }
    MessageBoxW(nullptr,
        L"Une autre fenêtre de zaalis est en train de démarrer ou de se fermer et ne répond pas.\n\nAttendez un instant puis relancez l’application. Si le message revient, terminez « zaalis.exe » dans le Gestionnaire des tâches.",
        WINDOW_TITLE, MB_ICONWARNING | MB_OK | MB_SETFOREGROUND);
    return false;
}

static bool g_editorClosing = false;
static LRESULT CALLBACK EditorWndProc(HWND hwnd, UINT msg, WPARAM w, LPARAM l) {
    if (msg == WM_SIZE && g_editorController) {
        RECT bounds; GetClientRect(hwnd, &bounds);
        g_editorController->put_Bounds(bounds);
        return 0;
    }
    if (msg == WM_CLOSE && g_editorView) {
        if (g_editorClosing) return 0;
        g_editorClosing = true;
        const HRESULT result = g_editorView->ExecuteScript(
            L"typeof state !== 'undefined' && Object.values(state.openFiles).some(file => file.unsaved)",
            Callback<ICoreWebView2ExecuteScriptCompletedHandler>(
                [hwnd](HRESULT result, LPCWSTR value) -> HRESULT {
                    g_editorClosing = false;
                    if (g_editor != hwnd) return S_OK;
                    const bool dirty = SUCCEEDED(result) && value && std::wstring(value) == L"true";
                    if (!dirty || MessageBoxW(hwnd, L"Des fichiers ne sont pas enregistrés. Fermer l’éditeur ?",
                            L"Zaalis Labs Éditeur", MB_ICONWARNING | MB_YESNO | MB_DEFBUTTON2) == IDYES) DestroyWindow(hwnd);
                    return S_OK;
                }).Get());
        if (SUCCEEDED(result)) return 0;
        g_editorClosing = false;
    }
    if (msg == WM_DESTROY) {
        if (g_editorController) g_editorController->Close();
        g_editorView.Reset();
        g_editorController.Reset();
        g_editor = nullptr;
        if (g_main && !IsWindowVisible(g_main)) DestroyWindow(g_main);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, w, l);
}

static void OpenEditor(const std::wstring& query) {
    if (!g_environment || query.size() > 32768 ||
        query.find_first_not_of(L"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789%&=+._~-*") != std::wstring::npos) return;
    g_editorRequest = query;
    if (g_editor) {
        ShowWindow(g_editor, IsIconic(g_editor) ? SW_RESTORE : SW_SHOW);
        SetForegroundWindow(g_editor);
        if (g_editorView) g_editorView->PostWebMessageAsString(query.c_str());
        return;
    }
    const HINSTANCE instance = GetModuleHandleW(nullptr);
    WNDCLASSW wc = {};
    wc.lpfnWndProc = EditorWndProc;
    wc.hInstance = instance;
    wc.lpszClassName = L"ZaalisEditorWindow";
    wc.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(1));
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    RegisterClassW(&wc);
    const HWND editor = g_editor = CreateWindowExW(0, wc.lpszClassName, L"Zaalis Labs Éditeur",
        WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 1200, 800, nullptr, nullptr, instance, nullptr);
    if (!editor) return;
    BOOL dark = TRUE;
    DwmSetWindowAttribute(editor, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
    ShowWindow(editor, SW_SHOW);
    const HRESULT result = g_environment->CreateCoreWebView2Controller(editor,
        Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
            [editor](HRESULT, ICoreWebView2Controller* controller) -> HRESULT {
                if (g_editor != editor) { if (controller) controller->Close(); return S_OK; }
                if (!controller) { DestroyWindow(editor); return S_OK; }
                g_editorController = controller;
                controller->get_CoreWebView2(&g_editorView);
                RECT bounds; GetClientRect(editor, &bounds); controller->put_Bounds(bounds);
                EventRegistrationToken token;
                g_editorView->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                    [](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                        LPWSTR source = nullptr, message = nullptr;
                        args->get_Source(&source);
                        if (source && IsAppSource(source) && SUCCEEDED(args->TryGetWebMessageAsString(&message)) &&
                            message && std::wstring(message) == L"show-ide") ShowMain();
                        CoTaskMemFree(source); CoTaskMemFree(message);
                        return S_OK;
                    }).Get(), &token);
                g_editorView->Navigate((ZaalisServer::AppUrl() + L"/?surface=editor&" + g_editorRequest).c_str());
                return S_OK;
            }).Get());
    if (FAILED(result)) DestroyWindow(editor);
}

// ---------------------------------------------------------------------------
// The main page. Nothing here fails in silence: a page that cannot load is
// asked for again, a component that cannot start is retried, then explained.
// ---------------------------------------------------------------------------
static const UINT     WM_SERVER_DOWN   = WM_APP + 41;
static const UINT_PTR TIMER_NAVIGATE   = 41;
static const UINT_PTR TIMER_CREATE     = 42;
static int            g_createFailures = 0;
static void CreateMainView(HWND hwnd);

static void CreateFailed(HWND hwnd, HRESULT result) {
    if (g_main != hwnd) return;                       // the window is closing
    if (++g_createFailures <= 3) { SetTimer(hwnd, TIMER_CREATE, 700, nullptr); return; }
    wchar_t text[640];
    swprintf_s(text, L"L’interface de zaalis n’a pas pu s’afficher (code 0x%08X).\n\nElle utilise le composant « Microsoft Edge WebView2 Runtime ». S’il manque ou est en cours de mise à jour, installez-le depuis le site de Microsoft (rechercher « WebView2 Runtime ») ou redémarrez Windows, puis réessayez.", static_cast<unsigned>(result));
    if (MessageBoxW(hwnd, text, WINDOW_TITLE, MB_ICONERROR | MB_RETRYCANCEL | MB_SETFOREGROUND) == IDRETRY) {
        g_createFailures = 0;
        SetTimer(hwnd, TIMER_CREATE, 50, nullptr);
    } else DestroyWindow(hwnd);
}

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM w, LPARAM l) {
    if (g_showMessage && msg == g_showMessage) { ShowMain(); return 0; }
    switch (msg) {
    case WM_TIMER:
        if (w == TIMER_CREATE) { KillTimer(hwnd, TIMER_CREATE); CreateMainView(hwnd); return 0; }
        if (w == TIMER_NAVIGATE) {
            KillTimer(hwnd, TIMER_NAVIGATE);
            if (g_webview) g_webview->Navigate(ZaalisServer::AppUrl().c_str());
            return 0;
        }
        break;
    case WM_SERVER_DOWN:
        if (MessageBoxW(hwnd,
            L"Le serveur de zaalis s’arrête dès qu’il démarre.\n\nLa cause est notée dans %LOCALAPPDATA%\\zaalis\\server-data\\logs\\ide-errors.log. Réessayer ?",
            WINDOW_TITLE, MB_ICONERROR | MB_RETRYCANCEL | MB_SETFOREGROUND) == IDRETRY) ZaalisServer::Retry();
        return 0;
    case WM_SIZE:
        if (g_controller) {
            RECT rc; GetClientRect(hwnd, &rc);
            g_controller->put_Bounds(rc);
        }
        return 0;
    case WM_DPICHANGED: {
        // Windows suggests a new window rect when DPI changes (e.g. moved to a 4K screen).
        RECT* prc = reinterpret_cast<RECT*>(l);
        SetWindowPos(hwnd, nullptr, prc->left, prc->top,
                     prc->right - prc->left, prc->bottom - prc->top,
                     SWP_NOZORDER | SWP_NOACTIVATE);
        ZaalisBrowser::UpdateDpi();
        return 0;
    }
    case WM_CLOSE:
        if (g_editor) { ShowWindow(hwnd, SW_HIDE); return 0; }
        break;
    case WM_DESTROY:
        RemovePropW(hwnd, PORT_PROP);
        g_main = nullptr;
        ZaalisLive::Shutdown();
        ZaalisBrowser::Shutdown();
        if (g_controller) g_controller->Close();
        g_webview.Reset();
        g_controller.Reset();
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, w, l);
}

static void CreateMainView(HWND hwnd) {
    std::wstring userDataDir = WebViewDataDir();
    // Last try: a damaged or locked profile must not keep the IDE from opening.
    if (g_createFailures == 3) userDataDir += L"-secours";
    const HRESULT started = CreateCoreWebView2EnvironmentWithOptions(nullptr, userDataDir.c_str(), nullptr,
        Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
            [hwnd](HRESULT result, ICoreWebView2Environment* env) -> HRESULT {
                if (!env) { CreateFailed(hwnd, result); return S_OK; }
                if (g_main != hwnd) return S_OK;
                g_environment = env;
                const HRESULT asked = env->CreateCoreWebView2Controller(hwnd,
                    Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                        [hwnd](HRESULT result, ICoreWebView2Controller* controller) -> HRESULT {
                            if (g_main != hwnd) { if (controller) controller->Close(); return S_OK; }
                            if (!controller) { CreateFailed(hwnd, result); return S_OK; }
                            g_createFailures = 0;
                            g_controller = controller;
                            g_controller->get_CoreWebView2(&g_webview);
                            RECT rc; GetClientRect(hwnd, &rc);
                            g_controller->put_Bounds(rc);
                            // Once for the window: they outlive a page view created again.
                            static bool servicesReady = false;
                            if (!servicesReady) {
                                servicesReady = true;
                                ZaalisBrowser::Initialize(hwnd, [](const std::wstring& json) {
                                    if (g_webview) g_webview->PostWebMessageAsJson(json.c_str());
                                });
                                ZaalisLive::Initialize([](const std::wstring& json) {
                                    if (g_webview) g_webview->PostWebMessageAsJson(json.c_str());
                                });
                            }
                            g_webview->AddScriptToExecuteOnDocumentCreated(
                                L"window.zaalisNativeCapabilities = Object.freeze({browser:true,browserEngine:'zaalis-webview2'});", nullptr);
                            EventRegistrationToken token;
                            g_controller->add_AcceleratorKeyPressed(
                                Callback<ICoreWebView2AcceleratorKeyPressedEventHandler>(
                                    [](ICoreWebView2Controller*, ICoreWebView2AcceleratorKeyPressedEventArgs* args) -> HRESULT {
                                        COREWEBVIEW2_KEY_EVENT_KIND kind; args->get_KeyEventKind(&kind);
                                        if (kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN) return S_OK;
                                        UINT key; args->get_VirtualKey(&key);
                                        const auto command = AppCommand(key, GetKeyState(VK_CONTROL) & 0x8000, GetKeyState(VK_SHIFT) & 0x8000, GetKeyState(VK_MENU) & 0x8000);
                                        if (command && g_webview) {
                                            args->put_Handled(TRUE);
                                            g_webview->PostWebMessageAsJson((std::wstring(L"{\"type\":\"uiCommand\",\"command\":\"") + command + L"\"}").c_str());
                                        }
                                        return S_OK;
                                    }).Get(), &token);
                            g_webview->add_WebMessageReceived(
                                Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                                    [](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                                        LPWSTR source = nullptr;
                                        args->get_Source(&source);
                                        bool trusted = source && IsAppSource(source);
                                        CoTaskMemFree(source);
                                        if (!trusted) return S_OK;
                                        LPWSTR message = nullptr;
                                        if (SUCCEEDED(args->TryGetWebMessageAsString(&message)) && message) {
                                            const std::wstring command(message);
                                            CoTaskMemFree(message);
                                            const std::wstring prefix = L"open-editor:";
                                            if (command.rfind(prefix, 0) == 0) OpenEditor(command.substr(prefix.size()));
                                            return S_OK;
                                        }
                                        LPWSTR json = nullptr;
                                        if (SUCCEEDED(args->get_WebMessageAsJson(&json)) && json) {
                                            if (!ZaalisLive::Dispatch(json)) ZaalisBrowser::Dispatch(json);
                                            CoTaskMemFree(json);
                                        }
                                        return S_OK;
                                    }).Get(), &token);
                            g_webview->add_NavigationCompleted(
                                Callback<ICoreWebView2NavigationCompletedEventHandler>(
                                    [hwnd](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
                                        BOOL loaded = TRUE;
                                        COREWEBVIEW2_WEB_ERROR_STATUS status = COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
                                        args->get_IsSuccess(&loaded);
                                        args->get_WebErrorStatus(&status);
                                        // The server is restarting: ask for the page until it is back.
                                        if (!loaded && status != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED) {
                                            SetTimer(hwnd, TIMER_NAVIGATE, 800, nullptr);
                                            return S_OK;
                                        }
                                        ReportNativeCapabilities();
                                        return S_OK;
                                    }).Get(), &token);
                            g_webview->add_ProcessFailed(
                                Callback<ICoreWebView2ProcessFailedEventHandler>(
                                    [hwnd](ICoreWebView2* view, ICoreWebView2ProcessFailedEventArgs* args) -> HRESULT {
                                        COREWEBVIEW2_PROCESS_FAILED_KIND kind = COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED;
                                        args->get_ProcessFailedKind(&kind);
                                        if (kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED) {
                                            // The whole component stopped (its own update, a crash): new view.
                                            g_webview.Reset();
                                            g_controller.Reset();
                                            g_environment.Reset();
                                            SetTimer(hwnd, TIMER_CREATE, 500, nullptr);
                                        } else if (kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED) {
                                            view->Reload();
                                        }
                                        return S_OK;
                                    }).Get(), &token);
                            // The dictation button records the microphone from the app's own
                            // page. Granting that here spares a permission prompt; every other
                            // origin or permission keeps WebView2's default behaviour.
                            g_webview->add_PermissionRequested(
                                Callback<ICoreWebView2PermissionRequestedEventHandler>(
                                    [](ICoreWebView2*, ICoreWebView2PermissionRequestedEventArgs* args) -> HRESULT {
                                        COREWEBVIEW2_PERMISSION_KIND kind = COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION;
                                        args->get_PermissionKind(&kind);
                                        LPWSTR uri = nullptr;
                                        args->get_Uri(&uri);
                                        bool trusted = uri && IsAppSource(uri);
                                        CoTaskMemFree(uri);
                                        if (trusted && kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE)
                                            args->put_State(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                                        return S_OK;
                                    }).Get(), &token);
                            g_webview->Navigate(ZaalisServer::AppUrl().c_str());
                            return S_OK;
                        }).Get());
                if (FAILED(asked)) CreateFailed(hwnd, asked);
                return S_OK;
            }).Get());
    if (FAILED(started)) CreateFailed(hwnd, started);
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE, PWSTR, int) {
    // 0) Crisp rendering on high-DPI / 4K screens (must be set before any window).
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    // ZAALIS_PORT (also read by the server) lets a development build run beside
    // the installed app.
    ZaalisServer::ReadPort();
    g_basePort = ZaalisServer::Port();

    if (!BecomeOnlyInstance()) return 0;

    // 1) Start the bundled server and wait until it answers. The integrated
    //    browser's private channel must exist first: the server inherits its
    //    name and one-time token through the environment.
    ZaalisServer::AvoidOccupiedPort();
    ZaalisBrowser::PrepareChannel();
    while (!ZaalisServer::Start(30000)) {
        if (MessageBoxW(nullptr,
            L"Le serveur de zaalis n’a pas démarré.\n\nVérifiez que zaalis-server.exe est présent à côté de l’application et qu’un antivirus ne le bloque pas, puis réessayez.",
            WINDOW_TITLE, MB_ICONERROR | MB_RETRYCANCEL | MB_SETFOREGROUND) != IDRETRY) {
            ZaalisServer::Stop();
            return 1;
        }
    }

    // 2) Create the main window.
    HICON appIcon = LoadIconW(hInst, MAKEINTRESOURCEW(1)); // icon embedded via app.rc

    WNDCLASSW wc = {};
    wc.lpfnWndProc   = WndProc;
    wc.hInstance     = hInst;
    wc.lpszClassName = WINDOW_CLASS;
    wc.hCursor       = LoadCursor(nullptr, IDC_ARROW);
    wc.hIcon         = appIcon;
    RegisterClassW(&wc);

    HWND hwnd = CreateWindowExW(
        0, wc.lpszClassName, WINDOW_TITLE, WS_OVERLAPPEDWINDOW,
        CW_USEDEFAULT, CW_USEDEFAULT, 1280, 800,
        nullptr, nullptr, hInst, nullptr);
    g_main = hwnd;
    SetPropW(hwnd, PORT_PROP, reinterpret_cast<HANDLE>(static_cast<INT_PTR>(g_basePort)));

    // Match the title bar to the IDE's dark background (Windows 10 2004+/11).
    BOOL dark = TRUE;
    DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
    COLORREF caption = RGB(0x0f, 0x0f, 0x12); // IDE background
    COLORREF textcol = RGB(0xe5, 0xe5, 0xe5);
    DwmSetWindowAttribute(hwnd, DWMWA_CAPTION_COLOR, &caption, sizeof(caption));
    DwmSetWindowAttribute(hwnd, DWMWA_TEXT_COLOR, &textcol, sizeof(textcol));

    ShowWindow(hwnd, SW_SHOWMAXIMIZED);

    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

    // 3) Create the WebView2 and navigate to the local app.
    ZaalisServer::Watch(hwnd, WM_SERVER_DOWN);
    CreateMainView(hwnd);

    // 4) Message loop.
    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    // 5) Stop watching the server, then stop it.
    ZaalisServer::Stop();
    g_environment.Reset();
    CoUninitialize();
    return 0;
}
