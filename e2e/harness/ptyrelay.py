# Runs a command on a pseudo-terminal and relays it over pipes, for e2e/harness/tty.ts:
# stdin is typed at the terminal as read (a burst stays a burst), the terminal's
# output goes to stdout, and each "<rows> <cols>" line on fd 3 resizes it (the
# kernel then sends the program SIGWINCH). Exits with the program's status.
# Usage: python3 -I ptyrelay.py <rows> <cols> <command> [args...]
import fcntl, os, pty, select, struct, sys, termios

rows, cols, argv = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.close(3)  # the control pipe is the relay's; holding it would keep the test waiting
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.execvp(argv[0], argv)

# Input waits in `pending` until the terminal takes it, so output is read meanwhile:
# a blocking write could wait on a program that waits on its own output.
os.set_blocking(fd, False)
inputs, pending, control = [0, fd, 3], b"", b""
while True:
    ready, writable, _ = select.select(inputs, [fd] if pending else [], [])
    if fd in writable:
        try:
            pending = pending[os.write(fd, pending):]
        except BlockingIOError:
            pass
    if fd in ready:
        try:
            chunk = os.read(fd, 65536)
        except BlockingIOError:
            continue
        except OSError:  # EIO: the program closed the terminal
            chunk = b""
        if not chunk:
            break
        os.write(1, chunk)
    if 0 in ready:
        data = os.read(0, 65536)
        if data:
            pending += data
        else:
            inputs.remove(0)
    if 3 in ready:
        data = os.read(3, 1024)
        if not data:
            inputs.remove(3)
        control += data
        while b"\n" in control:
            line, control = control.split(b"\n", 1)
            r, c = map(int, line.split())
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))

_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
