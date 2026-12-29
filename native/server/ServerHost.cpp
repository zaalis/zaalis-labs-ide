#include <winsock2.h>
#include <ws2tcpip.h>
#include "ServerHost.h"
#include <thread>

namespace ZaalisServer {

static const wchar_t* SERVER_EXE = L"zaalis-server.exe";
static int          g_port = 3000;
static bool         g_portChosen = false;    // set by ZAALIS_PORT: never moved
static std::wstring g_url = L"http://localhost:3000";
static HANDLE       g_job = nullptr;
static HANDLE       g_server = nullptr;      // current server process
static HANDLE       g_quit = nullptr;        // set when the app is closing
static HANDLE       g_retry = nullptr;       // the user asked to try again
static std::thread  g_watcher;

int Port() { return g_port; }
const std::wstring& AppUrl() { return g_url; }

static void UsePort(int port) {
    g_port = port;
    g_url = L"http://localhost:" + std::to_wstring(port);
}

void ReadPort() {
    wchar_t text[16] = {};
    if (!GetEnvironmentVariableW(L"ZAALIS_PORT", text, 16)) return;
    const int value = _wtoi(text);
    if (value > 0 && value < 65536) { UsePort(value); g_portChosen = true; }
}

static std::wstring ExeDir() {
    wchar_t buf[MAX_PATH];
    GetModuleFileNameW(nullptr, buf, MAX_PATH);
    std::wstring p(buf);
    const size_t pos = p.find_last_of(L"\\/");
    return pos == std::wstring::npos ? L"." : p.substr(0, pos);
}

// Winsock stays initialised for the life of the process.
static bool Sockets() {
    static const bool ready = [] { WSADATA data; return WSAStartup(MAKEWORD(2, 2), &data) == 0; }();
    return ready;
}

static int Loopback(int family, int port, sockaddr_storage& address) {
    if (family == AF_INET) {
        auto* v4 = reinterpret_cast<sockaddr_in*>(&address);
        v4->sin_family = AF_INET; v4->sin_port = htons(static_cast<u_short>(port));
        InetPtonW(AF_INET, L"127.0.0.1", &v4->sin_addr);
        return sizeof(*v4);
    }
    auto* v6 = reinterpret_cast<sockaddr_in6*>(&address);
    v6->sin6_family = AF_INET6; v6->sin6_port = htons(static_cast<u_short>(port));
    v6->sin6_addr = in6addr_loopback;
    return sizeof(*v6);
}

// Taking the port for an instant is the quick way to know that nobody listens on
// it: a refused connection takes Windows over a second.
static bool Free(int family, int port) {
    const SOCKET s = socket(family, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return true;        // no IPv6 on this machine
    const BOOL alone = TRUE;
    setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&alone), sizeof(alone));
    sockaddr_storage address = {};
    const int size = Loopback(family, port, address);
    const bool ok = bind(s, reinterpret_cast<sockaddr*>(&address), size) == 0 || WSAGetLastError() == WSAEADDRNOTAVAIL;
    closesocket(s);
    return ok;
}

// Connects without waiting more than `ms`: a filtered port must not freeze the start.
static SOCKET Connect(int family, int port, int ms) {
    const SOCKET s = socket(family, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return s;
    u_long async = 1;
    ioctlsocket(s, FIONBIO, &async);
    sockaddr_storage address = {};
    const int size = Loopback(family, port, address);
    connect(s, reinterpret_cast<sockaddr*>(&address), size);
    fd_set writable, failed;
    FD_ZERO(&writable); FD_SET(s, &writable);
    FD_ZERO(&failed); FD_SET(s, &failed);
    timeval wait = { ms / 1000, (ms % 1000) * 1000 };
    if (select(0, nullptr, &writable, &failed, &wait) != 1 || !FD_ISSET(s, &writable)) { closesocket(s); return INVALID_SOCKET; }
    async = 0;
    ioctlsocket(s, FIONBIO, &async);
    return s;
}

// The public "who am I" route answers the same JSON on every zaalis version.
static Answer Ask(int family, int port, int ms) {
    if (Free(family, port)) return Answer::Nothing;
    const SOCKET s = Connect(family, port, 1000);
    if (s == INVALID_SOCKET) return Answer::Nothing;
    const DWORD limit = static_cast<DWORD>(ms);
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&limit), sizeof(limit));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&limit), sizeof(limit));
    const std::string request = "GET /api/auth/me HTTP/1.1\r\nHost: localhost:" + std::to_string(port) + "\r\nAccept: application/json\r\nConnection: close\r\n\r\n";
    std::string reply;
    if (send(s, request.c_str(), static_cast<int>(request.size()), 0) > 0) {
        char chunk[2048];
        int read;
        while (reply.size() < 65536 && (read = recv(s, chunk, sizeof(chunk), 0)) > 0) reply.append(chunk, read);
    }
    closesocket(s);
    return reply.find("\"authenticated\"") != std::string::npos ? Answer::Zaalis : Answer::OtherProgram;
}

static Answer AnswerOn(int port, int ms) {
    if (!Sockets()) return Answer::Nothing;
    const Answer v4 = Ask(AF_INET, port, ms);
    if (v4 == Answer::OtherProgram) return v4;
    // "localhost" may lead to ::1 first: a program listening there only would
    // be shown in place of the IDE.
    const Answer v6 = Ask(AF_INET6, port, ms);
    return v6 == Answer::OtherProgram ? v6 : v4;
}

void AvoidOccupiedPort() {
    if (g_portChosen || AnswerOn(g_port, 3000) != Answer::OtherProgram) return;
    for (int port = g_port + 10; port < g_port + 60; ++port) {
        if (AnswerOn(port, 1000) != Answer::Nothing) continue;
        UsePort(port);
        // Read by the server, and by the programs it starts.
        SetEnvironmentVariableW(L"ZAALIS_PORT", std::to_wstring(port).c_str());
        return;
    }
}

// Launch the Node server inside a Job Object marked KILL_ON_JOB_CLOSE.
static bool Launch() {
    if (!g_job && (g_job = CreateJobObjectW(nullptr, nullptr))) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = {};
        info.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
            JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
        SetInformationJobObject(g_job, JobObjectExtendedLimitInformation, &info, sizeof(info));
    }

    const std::wstring exe = ExeDir() + L"\\" + SERVER_EXE;
    std::wstring cmd = L"\"" + exe + L"\"";

    STARTUPINFOW si = { sizeof(si) };
    PROCESS_INFORMATION pi = {};
    // Create suspended so the child can be assigned to the job before it runs.
    if (!CreateProcessW(exe.c_str(), &cmd[0], nullptr, nullptr, FALSE,
                        CREATE_NO_WINDOW | CREATE_SUSPENDED, nullptr, ExeDir().c_str(), &si, &pi)) return false;

    if (g_job) AssignProcessToJobObject(g_job, pi.hProcess);
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    if (g_server) CloseHandle(g_server);
    g_server = pi.hProcess;
    return true;
}

static bool Exited() { return !g_server || WaitForSingleObject(g_server, 0) == WAIT_OBJECT_0; }

bool Start(int timeoutMs) {
    const ULONGLONG deadline = GetTickCount64() + timeoutMs;
    int launches = 0;
    do {
        const Answer answer = AnswerOn(g_port, 2000);
        // Ours, or one the terminal command already runs.
        if (answer == Answer::Zaalis) return true;
        if (Exited()) {
            // An antivirus scan or a port being released can stop the first try.
            if (launches >= 4 || !Launch()) { if (++launches >= 4) return false; }
            else ++launches;
        }
        Sleep(150);
    } while (GetTickCount64() < deadline);
    return false;
}

// The window is useless without its server: start it again when it dies. An exit
// code of 0 is a deliberate stop (update, "close the IDE") and is left alone.
static void Supervise(HWND window, UINT downMessage) {
    int quick = 0;
    while (g_server) {
        const ULONGLONG started = GetTickCount64();
        HANDLE handles[] = { g_quit, g_server };
        if (WaitForMultipleObjects(2, handles, FALSE, INFINITE) != WAIT_OBJECT_0 + 1) return;
        DWORD code = 0;
        GetExitCodeProcess(g_server, &code);
        if (code == 0) return;
        quick = GetTickCount64() - started < 10000 ? quick + 1 : 0;
        if (WaitForSingleObject(g_quit, 500) == WAIT_OBJECT_0) return;
        // Another zaalis server may hold the port (terminal command): wait for it to go.
        while (AnswerOn(g_port, 1000) == Answer::Zaalis) if (WaitForSingleObject(g_quit, 2000) == WAIT_OBJECT_0) return;
        while (quick > 5 || !Launch()) {
            // It cannot start: say so, and wait for the user's answer.
            PostMessageW(window, downMessage, 0, 0);
            HANDLE choice[] = { g_quit, g_retry };
            if (WaitForMultipleObjects(2, choice, FALSE, INFINITE) != WAIT_OBJECT_0 + 1) return;
            quick = 0;
        }
    }
}

void Watch(HWND window, UINT downMessage) {
    g_quit = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    g_retry = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (g_quit && g_retry) g_watcher = std::thread(Supervise, window, downMessage);
}

void Retry() { if (g_retry) SetEvent(g_retry); }

void Stop() {
    if (g_quit) SetEvent(g_quit);
    if (g_watcher.joinable()) g_watcher.join();
    // Closing the job kills the server (also happens on process exit).
    if (g_job) CloseHandle(g_job);
    g_job = nullptr;
}

}  // namespace ZaalisServer
