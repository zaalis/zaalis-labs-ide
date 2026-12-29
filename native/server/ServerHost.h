#pragma once
// The bundled Node server: started, recognised, watched and stopped here.
#include <windows.h>
#include <string>

namespace ZaalisServer {

// What answers on the port, on either loopback address.
enum class Answer { Nothing, Zaalis, OtherProgram };

int Port();
const std::wstring& AppUrl();

// Port from ZAALIS_PORT, 3000 otherwise. Call once, before anything else.
void ReadPort();
// Another program (a web project under development…) already uses the default
// port: move to the next free one instead of showing that program's page.
void AvoidOccupiedPort();

// Starts the server and waits until it answers. False when it cannot run.
bool Start(int timeoutMs);
// Watches it and starts it again when it dies. `window` receives `downMessage`
// when it keeps stopping; Retry() then lets the watcher try again.
void Watch(HWND window, UINT downMessage);
void Retry();
// Ends the watcher, then the server.
void Stop();

}  // namespace ZaalisServer
