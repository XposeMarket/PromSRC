// null means the snapshot is inconclusive: use the existing PowerShell query.
// Include IPv6 in the snapshot (netstat -p tcp alone excludes TCPv6 on Windows).
export function ownersFromWindowsNetstat(output: string, port: number): number[] | null {
  const owners = new Set<number>();
  let sawTcp = false;
  for (const line of output.split(/\r?\n/)) {
    const [protocol, local, , state, pid] = line.trim().split(/\s+/);
    if (protocol?.toUpperCase() !== 'TCP') continue;
    const endpoint = /:(\d+)$/.exec(local || '');
    if (!endpoint || !state || !/^\d+$/.test(pid || '')) return null;
    sawTcp = true;
    if (Number(endpoint[1]) !== port) continue;
    // A localized state, non-listening connection, or invalid pid is not
    // evidence of a listener. Let Get-NetTCPConnection decide this case.
    if (/^(ESTABLISHED|TIME_WAIT|CLOSE_WAIT|FIN_WAIT_[12]|SYN_SENT|SYN_RECEIVED|LAST_ACK|CLOSING|CLOSED|DELETE_TCB|BOUND)$/i.test(state)) continue;
    if (state.toUpperCase() !== 'LISTENING' || Number(pid) <= 0) return null;
    owners.add(Number(pid));
  }
  return sawTcp ? [...owners] : null;
}
