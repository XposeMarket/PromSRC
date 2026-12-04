// Source contract for the Windows desktop helper's window capture (WGC) hot path.
// Portable: reads native/desktop-helper-windows/main.cpp, runs on any OS.
//
// The helper reuses ONE D3D11 device per process because D3D11CreateDevice
// dominated every window capture (median ~125 ms of ~200 ms on the dev PC,
// 2026-12-04; verified background clicks capture twice). The reuse must never
// turn into frame/pixel reuse: every capture keeps its own capture item, frame
// pool, session and a brand-new frame, and no texture or pixel buffer outlives
// the request. A lost device must be rebuilt rather than poisoning captures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// DESKTOP_HELPER_MAIN_CPP lets a reviewer point the contract at another revision (e.g. the pre-fix file) to see it fail.
const sourcePath = process.env.DESKTOP_HELPER_MAIN_CPP || path.join(root, 'native/desktop-helper-windows/main.cpp');
const source = fs.readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n');

function body(signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(open, i + 1);
  }
  throw new Error(`unterminated ${signature}`);
}
const stripComments = (text) => text.replace(/\/\/.*$/gm, '');

// 1. Device creation happens once, behind capture_d3d(), never per capture.
const makeCalls = stripComments(source).match(/\bmake_d3d\(\)/g) || [];
assert.equal(makeCalls.length, 2, 'make_d3d() must be defined once and called only from capture_d3d()');
const deviceGetter = body('D3DContext& capture_d3d()');
assert.match(deviceGetter, /make_d3d\(\)/, 'capture_d3d must lazily create the shared device');
assert.match(deviceGetter, /d3d_device_lost\(\*g_capture_d3d\)\)\s*g_capture_d3d\.reset\(\)/, 'a removed/reset device must be dropped before reuse');
assert.match(body('bool d3d_device_lost('), /GetDeviceRemovedReason\(\)\s*!=\s*S_OK/, 'device loss must be detected with GetDeviceRemovedReason');

// 2. The shared state is the GPU device only: no textures, frames or pixel buffers.
const contextStruct = body('struct D3DContext');
assert.doesNotMatch(contextStruct, /Texture|Frame|Surface|BYTE|vector|png/i, 'D3DContext must hold only the device, its context and the WinRT device');
assert.doesNotMatch(stripComments(source), /static[^;\n]*(ID3D11Texture2D|Direct3D11CaptureFrame|IDirect3DSurface)/, 'no capture texture or frame may be cached statically');
assert.doesNotMatch(stripComments(source), /^\s*(std::unique_ptr|ComPtr|wgc::)[^;\n]*(Frame|Texture|Surface)[^;\n]*g_\w+/m, 'no global may hold a capture frame or texture');

// 3. Every capture is a fresh, per-request WGC capture of that exact HWND.
const capture = body('std::string capture_window_with(HWND hwnd, D3DContext& d3d)');
for (const [pattern, why] of [
  [/IsWindow\(hwnd\)/, 'the HWND must still be validated per capture'],
  [/item_for_window\(hwnd\)/, 'a new capture item for the exact HWND per capture'],
  [/Direct3D11CaptureFramePool::CreateFreeThreaded\(/, 'a new frame pool per capture'],
  [/pool\.CreateCaptureSession\(item\)/, 'a new capture session per capture'],
  [/session\.StartCapture\(\)/, 'capture must start a new session'],
  [/FrameArrived\(/, 'capture must wait for a frame produced by this session'],
  [/WaitForSingleObject\(event\.get\(\), 10'000\)/, 'the fresh-frame wait budget must be unchanged'],
  [/session\.Close\(\);\s*\n\s*pool\.Close\(\);/, 'session and pool must be closed after each capture'],
  [/captured\.Close\(\)/, 'the frame must be released after encoding'],
  [/encode_png\(d3d\.device\.Get\(\), d3d\.context\.Get\(\)/, 'encoding uses the shared device but a per-call staging texture'],
]) assert.match(capture, pattern, why);
assert.doesNotMatch(capture, /make_d3d\(\)/, 'capture_window_with must not create a D3D device');
const encoder = body('void encode_png(ID3D11Device* device');
assert.match(encoder, /ComPtr<ID3D11Texture2D> staging;\s*\n\s*winrt::check_hresult\(device->CreateTexture2D\(/, 'staging texture must be created per call');

// 4. Failure handling: rebuild once only for a lost device; everything else propagates.
const wrapper = body('std::string capture_window(HWND hwnd)');
assert.match(wrapper, /capture_window_with\(hwnd, capture_d3d\(\)\)/, 'capture_window must use the shared device');
assert.match(wrapper, /if \(!g_capture_d3d \|\| !d3d_device_lost\(\*g_capture_d3d\)\) throw;/, 'non-device failures must propagate unchanged');
assert.equal((wrapper.match(/capture_window_with\(/g) || []).length, 2, 'exactly one retry after a device loss');

// 5. Request routing is unchanged: capture(kind=window) still goes through capture_window.
assert.match(source, /write_result\(id, capture_window\(reinterpret_cast<HWND>\(static_cast<intptr_t>\(raw_handle\)\)\)\);/, 'capture(window) must route through capture_window');

// 6. The background focus-steal guard is deliberately untouched by this change (same observation window).
assert.equal((stripComments(source).match(/for \(int i = 0; i < 6 && !guard\.stolen\(\); \+\+i\) Sleep\(25\);/g) || []).length, 2, 'UIA invoke and Chromium posted-click focus guards must keep their original watch loop');

console.log('desktop helper capture device contract: ok (shared device only; per-request item/pool/session/frame/staging; lost-device rebuild once)');
