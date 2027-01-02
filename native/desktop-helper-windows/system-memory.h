#pragma once

#include <windows.h>
#include <psapi.h>
#include <tlhelp32.h>
#include <winrt/base.h>
#include <map>
#include <string>
#include <vector>

namespace system_memory {

// Windows supplies a system-wide low-memory signal, not a macOS-style
// three-level pressure value. A failed query must never mean "normal".
inline const char* low_memory_json() {
  winrt::handle event{CreateMemoryResourceNotification(LowMemoryResourceNotification)};
  BOOL low = FALSE;
  if (!event || !QueryMemoryResourceNotification(event.get(), &low)) return "null";
  return low ? "true" : "false";
}

// Take one parent snapshot, then query only the desktop tree. A process can
// outlive its parent on Windows: ignore children older than a reused parent PID.
// Return only an aggregate, never process names, paths or command lines.
inline uint64_t desktop_working_set(DWORD root, DWORD gateway) {
  if (root <= 1 || gateway <= 1 || root == gateway) return 0;
  const HANDLE raw = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (raw == INVALID_HANDLE_VALUE) return 0;
  winrt::handle snapshot{raw};
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  std::multimap<DWORD, DWORD> children;
  if (!Process32FirstW(snapshot.get(), &entry)) return 0;
  do {
    children.emplace(entry.th32ParentProcessID, entry.th32ProcessID);
  } while (Process32NextW(snapshot.get(), &entry));
  if (GetLastError() != ERROR_NO_MORE_FILES) return 0;

  std::vector<std::pair<DWORD, FILETIME>> pending{{root, FILETIME{}}};
  uint64_t sum = 0;
  bool includes_gateway = false;
  while (!pending.empty()) {
    const auto [pid, parent_start] = pending.back();
    pending.pop_back();
    winrt::handle process{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)};
    FILETIME start{}, exit_time{}, kernel{}, user{};
    if (!process || !GetProcessTimes(process.get(), &start, &exit_time, &kernel, &user)
        || CompareFileTime(&start, &parent_start) < 0) continue;
    PROCESS_MEMORY_COUNTERS counters{};
    if (!GetProcessMemoryInfo(process.get(), &counters, sizeof(counters))) continue;
    sum += counters.WorkingSetSize;
    if (pid == gateway) includes_gateway = true;
    const auto [first, last] = children.equal_range(pid);
    for (auto it = first; it != last; ++it) {
      if (it->second != root) pending.emplace_back(it->second, start);
    }
  }
  return includes_gateway ? sum : 0;
}

inline std::string sample(DWORD root, DWORD gateway) {
  const auto bytes = desktop_working_set(root, gateway);
  return std::string("{\"lowMemory\":") + low_memory_json()
      + ",\"workingSetBytes\":" + std::to_string(bytes) + "}";
}

} // namespace system_memory
