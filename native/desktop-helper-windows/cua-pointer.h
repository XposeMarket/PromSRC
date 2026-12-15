// Included in the helper's private namespace. All rendering is on its existing
// no-activate overlay thread.
std::atomic<HWND> g_overlay{nullptr};
constexpr UINT WM_PROM_OVERLAY = WM_APP + 41;
#include "cua-click-bloom.h"
constexpr COLORREF CUA_KEY = RGB(255, 0, 255);
struct CuaTarget {
  POINT pt;
  HWND root;
  bool clicked, ringOnly;
};
std::mutex cua_mutex;
CuaTarget cua_pending{};
unsigned long long cua_revision = 0;
std::once_flag cua_thread_once;
struct CuaPaint {
  HWND root = nullptr;
  double x = 0, y = 0, sx = 0, sy = 0, dx = 0, dy = 0, len = 0, duration = 0;
  ULONGLONG at = 0;
  bool motion = true, clicked = false, ringOnly = false;
  unsigned long long applied = 0;
  COLORREF ink = RGB(21, 20, 17), rim = RGB(214, 183, 94),
           letters = RGB(242, 235, 221);
};
void cua_palette(CuaPaint &p) {
  HIGHCONTRASTW hc{sizeof(hc)};
  if (SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(hc), &hc, 0) &&
      (hc.dwFlags & HCF_HIGHCONTRASTON)) {
    p.ink = GetSysColor(COLOR_WINDOW);
    p.rim = p.letters = GetSysColor(COLOR_WINDOWTEXT);
    return;
  }
  try {
    const wchar_t *profile = _wgetenv(L"PROMETHEUS_ELECTRON_DATA_DIR");
    if (!profile)
      profile = _wgetenv(L"PROMETHEUS_INSTANCE_DATA_DIR");
    auto roaming = _wgetenv(L"APPDATA");
    if (!profile && !roaming)
      return;
    std::ifstream f((profile ? std::filesystem::path(profile)
                             : std::filesystem::path(roaming) / L"Prometheus") /
                        L"desktop-activity.palette",
                    std::ios::binary);
    char b[48]{};
    f.read(b, 48);
    if (f.gcount() != 47)
      return;
    auto color = [&](int n, COLORREF def) {
      std::string s(b + n * 8, 7);
      if (s[0] != '#' ||
          s.find_first_not_of("0123456789abcdefABCDEF", 1) != std::string::npos)
        return def;
      auto z = std::stoul(s.substr(1), nullptr, 16);
      return RGB(z >> 16, (z >> 8) & 255, z & 255);
    };
    p.ink = color(1, p.ink);
    p.rim = color(4, p.rim);
    p.letters = color(2, p.letters);
  } catch (...) {
  }
}
LRESULT CALLBACK overlay_proc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
  static CuaPaint p;
  static POINT end{};
  const auto now = GetTickCount64();
  switch (msg) {
  case WM_PROM_OVERLAY: {
    CuaTarget t;
    {
      std::lock_guard<std::mutex> lock(cua_mutex);
      if (p.applied == cua_revision) return 0;
      p.applied = cua_revision;
      t = cua_pending;
    }
    bool same = !t.ringOnly && !p.ringOnly && IsWindowVisible(h) && p.root == t.root;
    p.clicked = t.clicked;
    p.ringOnly = t.ringOnly;
    p.root = t.root;
    end = t.pt;
    p.sx = same ? p.x : end.x;
    p.sy = same ? p.y : end.y;
    p.dx = end.x - p.sx;
    p.dy = end.y - p.sy;
    p.len = std::hypot(p.dx, p.dy);
    p.at = now;
    BOOL motion = TRUE;
    SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &motion, 0);
    p.motion = motion != FALSE;
    p.duration =
        p.motion && p.len > 1 ? std::min(980., 330. + p.len * .72) : 0.;
    cua_palette(p);
    SetTimer(h, 1, 16, nullptr);
  }
    [[fallthrough]];
  case WM_TIMER: {
    HWND hit = GetAncestor(WindowFromPoint(end), GA_ROOT);
    // Visible-at-point, not foreground: background actions must still mark
    // their real target window wherever it is actually visible on screen.
    if (!p.root || !IsWindow(p.root) ||
        (hit != p.root && hit != h) || now - p.at > 3500 ||
        (p.ringOnly && (!p.motion || now - p.at >= CUA_BLOOM_MS))) {
      KillTimer(h, 1);
      ShowWindow(h, SW_HIDE);
      return 0;
    }
    double t = p.duration ? std::min(1., (now - p.at) / p.duration) : 1.,
           u = cua_smooth(t),
           arc = p.len > 0
                     ? 4 * u * (1 - u) * std::min(18., p.len * .065) / p.len
                     : 0.;
    p.x = p.sx + p.dx * u + p.dy * arc;
    p.y = p.sy + p.dy * u - p.dx * arc;
    const double d = GetDpiForWindow(p.root) / 96.;
    SetWindowPos(h, HWND_TOPMOST, (int)std::round(p.x - CUA_HOT * d),
                 (int)std::round(p.y - CUA_HOT * d), (int)std::ceil(CUA_W * d),
                 (int)std::ceil(CUA_H * d), SWP_NOACTIVATE | SWP_SHOWWINDOW);
    InvalidateRect(h, nullptr, FALSE);
    if (t == 1 && now - p.at > p.duration + (p.clicked && p.motion ? CUA_BLOOM_MS : 0.))
      SetTimer(h, 1, 160, nullptr);
    return 0;
  }
  case WM_NCHITTEST:
    return HTTRANSPARENT;
  case WM_MOUSEACTIVATE:
    return MA_NOACTIVATE;
  case WM_PAINT: {
    PAINTSTRUCT ps{};
    BeginPaint(h, &ps);
    static CuaBitmap buffer;
    RECT r{};
    GetClientRect(h, &r);
    if (!buffer.resize(r.right, r.bottom)) { EndPaint(h,&ps); return 0; }
    HDC dc = buffer.dc;
    int saved = SaveDC(dc);
    HBRUSH key = CreateSolidBrush(CUA_KEY);
    FillRect(dc, &r, key);
    DeleteObject(key);
    SetMapMode(dc, MM_ANISOTROPIC);
    SetWindowExtEx(dc, CUA_W, CUA_H, nullptr);
    SetWindowOrgEx(dc, 14-CUA_HOT, 14-CUA_HOT, nullptr);
    SetViewportExtEx(dc, r.right, r.bottom, nullptr);
    auto pen = CreatePen(PS_SOLID, 2, p.rim);
    auto fill = CreateSolidBrush(p.ink);
    SelectObject(dc, pen);
    SelectObject(dc, fill);
    HFONT font = nullptr;
    if (!p.ringOnly) {
    POINT pts[] = {{14, 14}, {15, 34}, {20, 30}, {23, 37},
                   {27, 35}, {23, 28}, {30, 28}};
    Polygon(dc, pts, 7);
    font =
        CreateFontW(-13, 0, 0, 0, 650, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
                    OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                    ANTIALIASED_QUALITY, DEFAULT_PITCH, L"Segoe UI");
    SelectObject(dc, font);
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, p.ink);
    for (int x = -1; x <= 1; x++)
      for (int y = -1; y <= 1; y++)
        TextOutW(dc, 35 + x, 27 + y, L"Prom", 4);
    SetTextColor(dc, p.letters);
    TextOutW(dc, 35, 27, L"Prom", 4);
    }
    RestoreDC(dc, saved);
    DeleteObject(pen);
    DeleteObject(fill);
    if (font) DeleteObject(font);
    const double age = (now - p.at) - p.duration;
    buffer.composite(CuaBloom(p.clicked && p.motion ? age : -1.), p.rim, p.ink);
    POINT origin{}; SIZE size{r.right,r.bottom};
    BLENDFUNCTION blend{AC_SRC_OVER,0,255,AC_SRC_ALPHA};
    UpdateLayeredWindow(h,nullptr,nullptr,&size,dc,&origin,0,&blend,ULW_ALPHA);
    EndPaint(h, &ps);
    return 0;
  }
  default:
    return DefWindowProcW(h, msg, wp, lp);
  }
}
void overlay_thread() {
  WNDCLASSW wc{};
  wc.lpfnWndProc = overlay_proc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.lpszClassName = L"PrometheusAgentCursor";
  RegisterClassW(&wc);
  HWND h =
      CreateWindowExW(WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST |
                          WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                      wc.lpszClassName, L"Prometheus agent cursor", WS_POPUP, 0,
                      0, CUA_W, CUA_H, nullptr, nullptr, wc.hInstance, nullptr);
  if (!h)
    return;
  SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE);
  g_overlay = h;
  PostMessageW(h, WM_PROM_OVERLAY, 0, 0);
  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0) > 0)
    DispatchMessageW(&msg);
}
void show_overlay(POINT pt, HWND root = nullptr, bool clicked = false, bool ringOnly = false) {
  if (!root)
    root = GetAncestor(WindowFromPoint(pt), GA_ROOT);
  // Draw only where the target is the window actually visible at the point, so
  // the pointer never floats over an unrelated window covering the target.
  if (!root || GetAncestor(WindowFromPoint(pt), GA_ROOT) != root)
    return;
  {
    std::lock_guard<std::mutex> lock(cua_mutex);
    cua_pending = {pt, root, clicked, ringOnly};
    ++cua_revision;
  }
  std::call_once(cua_thread_once, [] { std::thread(overlay_thread).detach(); });
  if (HWND h = g_overlay.load())
    PostMessageW(h, WM_PROM_OVERLAY, 0, 0);
}
