"""Socket-activated NixOS cgroup v2 broker for the Agentbox Docker scope."""
import ctypes
import json
import os
from pathlib import Path
import re
import socket
import struct
import sys


SCOPE = re.compile(r'0::(/system.slice/system-agentbox.slice/docker-[0-9a-f]{64}\.scope)(?:/main)?')
GROUP = re.compile(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}')


def require(value):
    if not value:
        raise ValueError('resource request rejected')


def members(group):
    return {int(n) for n in (group / 'cgroup.procs').read_text().split() if n != '0'}


def write(path, value):
    # O_NONBLOCK avoids synchronous reclaim in the broker on live reductions.
    fd = os.open(path, os.O_WRONLY | os.O_NONBLOCK)
    try:
        data = str(value).encode('ascii')
        require(os.write(fd, data) == len(data))
    finally:
        os.close(fd)


def prepare(scope):
    # v2 forbids internal processes. Keep *all* charges below Docker's own
    # scope. Modern runc exec falls back to PID 1's leaf on EBUSY.
    main = scope / 'main'
    main.mkdir(exist_ok=True)
    if not {'cpu', 'memory'} <= set((scope / 'cgroup.subtree_control').read_text().split()):
        for _ in range(16):
            pids = members(scope)
            if not pids:
                break
            for pid in pids:
                try:
                    write(main / 'cgroup.procs', pid)
                except ProcessLookupError:
                    pass
        write(scope / 'cgroup.subtree_control', '+cpu +memory')
    return main


def limits(group, preset):
    p = preset or {}
    write(group / 'cpu.max', f"{p['cpuLimit'] * 100000} 100000" if p.get('cpuLimit') else 'max 100000')
    write(group / 'memory.high', p.get('memoryHigh') or 'max')
    write(group / 'memory.max', p.get('memoryMax') or 'max')


def stats(group):
    peak = group / 'memory.peak'
    events = dict(line.split() for line in (group / 'memory.events').read_text().splitlines())
    return {'currentBytes': int((group / 'memory.current').read_text()),
            'peakBytes': int(peak.read_text()) if peak.exists() else None,
            'oomKills': int(events['oom_kill'])}


def handle(scope, request, presets):
    action, key = request['action'], request['group']
    require(GROUP.fullmatch(key))
    group = scope / ('pi-' + key)
    if action == 'read':
        return stats(group)
    if action == 'release':
        # Never move survivors back to the unbounded leaf. The PID namespace
        # normally reaps them; retry removal on the next launch if still busy.
        try:
            group.rmdir()
        except OSError:
            pass
        return None
    name = request['name']
    preset = presets[name] if name is not None else None
    require(request['preset'] == preset)  # reject stale runtime/host policy
    if action == 'join':
        pid = request['pid']
        require(type(pid) is int and pid > 1)
        main = prepare(scope)
        require(pid in members(main))
        for old in scope.glob('pi-*'):
            if GROUP.fullmatch(old.name[3:]):
                try:
                    old.rmdir()  # kernel rejects populated groups
                except OSError:
                    pass
        group.mkdir()
        limits(group, preset)
        write(group / 'cgroup.procs', pid)
        require(pid in members(group))
    else:
        require(action == 'set')
        limits(group, preset)
    return stats(group)


def launcher_child(peer, local_pid):
    # Only a direct child of the connecting supervisor, not an arbitrary PID
    # from the shared main leaf. NSpid is ordered from host to inner namespace.
    require(type(local_pid) is int and local_pid > 1)
    for child in (peer / 'task' / peer.name / 'children').read_text().split():
        try:
            status = (peer.parent / child / 'status').read_text().splitlines()
        except (FileNotFoundError, ProcessLookupError):
            continue
        fields = dict(line.split(':', 1) for line in status if ':' in line)
        if fields['PPid'].strip() == peer.name and int(fields['NSpid'].split()[-1]) == local_pid:
            return True
    return False


def serve(conn, presets):
    # Never accept a host PID, cgroup path, executable, or knob from the client.
    # Resolve the kernel-authenticated peer in the dedicated Docker slice and
    # do every cgroup.procs operation inside its private PID namespace. Even a
    # recycled local PID cannot target a host task. No Docker socket required.
    peer, uid, _ = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    require(uid == 1000 and peer > 1)
    conn.settimeout(2)
    with conn.makefile('rb') as stream:
        line = stream.readline(1025)
    require(line.endswith(b'\n') and len(line) <= 1024)
    request = json.loads(line)
    proc = Path('/proc') / str(peer)
    ns = os.open(proc / 'ns/pid', os.O_RDONLY)
    try:
        require(os.fstat(ns).st_ino != os.stat('/proc/self/ns/pid').st_ino)
        match = SCOPE.fullmatch((proc / 'cgroup').read_text().strip())
        require(match)
        scope = Path('/sys/fs/cgroup' + match[1])
        if request['action'] == 'join':
            require(launcher_child(proc, request['pid']))
        require(os.path.samestat(os.fstat(ns), os.stat(proc / 'ns/pid')))
        # Prevent /proc access to the short-lived host helper from the container.
        require(ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) == 0)  # PR_SET_DUMPABLE
        os.setns(ns, os.CLONE_NEWPID)
    finally:
        os.close(ns)
    pid = os.fork()
    if not pid:
        try:
            result = handle(scope, request, presets)
            conn.sendall(json.dumps({'ok': True, 'stats': result}).encode())
            os._exit(0)
        except Exception as exc:
            print('pi-resources:', type(exc).__name__, getattr(exc, 'errno', None), file=sys.stderr)
            os._exit(1)
    os.waitpid(pid, 0)


if __name__ == '__main__':
    # systemd Accept=yes: one connection per service and no persistent worker
    # in the container's PID namespace. Serialize setup and cleanup on the host.
    import fcntl
    presets = json.loads(Path(sys.argv[1]).read_text())
    with socket.socket(fileno=0) as conn, open('/run/agentbox-resources.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            serve(conn, presets)
        except (OSError, KeyError, ValueError, TypeError) as exc:
            print('pi-resources: invalid peer or request:', type(exc).__name__, getattr(exc, 'errno', None), file=sys.stderr)
            sys.exit(1)
