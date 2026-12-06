// Private to the overlay thread. Premultiplied BGRA for UpdateLayeredWindow;
// blend our artwork only, never sample the user's desktop. Dimensions in DIPs.
constexpr int CUA_HOT = 42, CUA_W = 116, CUA_H = 86;
constexpr double CUA_BLOOM_MS = 1450.;
inline double cua_unit(double v) { return std::clamp(v, 0., 1.); }
inline double cua_smooth(double t) { t = cua_unit(t); return t * t * (3 - 2 * t); }
struct CuaBloom {
  double radius = 0, opacity = 0, glow = 0;
  explicit CuaBloom(double age) {
    if (age <= 0 || age >= CUA_BLOOM_MS) return;
    double t = age / CUA_BLOOM_MS;
    radius = 8 + 27 * (1 - (1 - t) * (1 - t));
    opacity = .94 * cua_smooth(t / .22) * (1 - cua_smooth((t - .52) / .48));
    glow = .67 * cua_smooth(t / .23) * (1 - cua_smooth((t - .30) / .70));
  }
  DWORD pixel(double d, COLORREF color, COLORREF ink) const {
    double edge = std::abs(d - radius);
    double rim = opacity * (1 - cua_smooth((edge - 1.55) / 1.4));
    double halo = glow * (1 - cua_smooth(d / 21.));
    double outline = .46 * opacity * (1 - cua_smooth((edge - 2.8) / 1.9));
    double accent = rim + halo * (1 - rim), under = (1 - accent) * outline;
    double a = accent + under;
    double light = .43 * rim * (1 - cua_smooth(std::abs(d - radius + .9) / 1.1));
    auto ch = [&](BYTE c, BYTE k) { return (DWORD)std::round(c * accent + k * under + (255 - c) * light); };
    return ((DWORD)std::round(255*a)<<24) | (ch(GetRValue(color),GetRValue(ink))<<16) |
           (ch(GetGValue(color),GetGValue(ink))<<8) | ch(GetBValue(color),GetBValue(ink));
  }
};
struct CuaBitmap {
  HDC dc = CreateCompatibleDC(nullptr);
  HBITMAP bitmap = nullptr; HGDIOBJ original = nullptr; DWORD *pixels = nullptr;
  int w = 0, h = 0;
  bool resize(int width, int height) {
    if (!dc || width <= 0 || height <= 0) return false;
    if (bitmap && w == width && h == height) return true;
    BITMAPINFO bi{}; bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = width; bi.bmiHeader.biHeight = -height;
    bi.bmiHeader.biPlanes = 1; bi.bmiHeader.biBitCount = 32; bi.bmiHeader.biCompression = BI_RGB;
    void *data = nullptr;
    HBITMAP next = CreateDIBSection(dc,&bi,DIB_RGB_COLORS,&data,nullptr,0);
    if (!next) return false;
    auto prev = SelectObject(dc,next);
    if (!prev || prev == HGDI_ERROR) { DeleteObject(next); return false; }
    if (bitmap) DeleteObject(bitmap); else original = prev;
    bitmap = next; pixels = static_cast<DWORD*>(data); w = width; h = height; return true;
  }
  ~CuaBitmap() { if(bitmap) { SelectObject(dc,original); DeleteObject(bitmap); } if(dc) DeleteDC(dc); }
  void composite(const CuaBloom& bloom, COLORREF rim, COLORREF ink) {
    GdiFlush();
    const double sx = (double)CUA_W/w, sy = (double)CUA_H/h;
    for (int y=0; y<h; ++y) for (int x=0; x<w; ++x) {
      DWORD &v = pixels[y*w+x];
      if ((v & 0xffffff) != 0xff00ff) { v |= 0xff000000; continue; } // Opaque arrow and wordmark.
      double dx = (x+.5)*sx-CUA_HOT, dy = (y+.5)*sy-CUA_HOT, d2 = dx*dx+dy*dy;
      v = bloom.opacity > 0 && d2 < 1600 ? bloom.pixel(std::sqrt(d2),rim,ink) : 0;
    }
  }
};
