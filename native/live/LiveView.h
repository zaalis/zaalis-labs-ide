#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <functional>
#include <string>

// Live picture of what the agent is working on, shown at the bottom of the chat:
// the window of Blender, Maya or Houdini (Windows.Graphics.Capture, so a window
// behind zaalis is still seen) or the visible page of the integrated browser.
// Frames are small JPEGs posted to the app's own page, only while it asks.
//
// All calls run on the shell's UI thread.
namespace ZaalisLive {
using PostCallback = std::function<void(const std::wstring&)>;
void Initialize(PostCallback post);
// Handles {"type":"liveView",...}; returns false for any other message.
bool Dispatch(const std::wstring& json);
void Shutdown();
}
