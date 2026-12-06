# Runs a command on a pseudo-terminal and relays it over pipes, for e2e/harness/tty.ts:
# stdin is typed at the terminal as is (one read, one write, so a burst stays a burst),
# the terminal's output goes to stdout, and each "<rows> <cols>" line on fd 3 resizes it
# (the kernel then sends the program SIGWINCH). Exits with the program's status.
# Usage: python3 -I ptyrelay.py <rows> <cols> <command> [args...]
import fcntl, os, pty, select, struct, sys, termios

rows, cols, argv = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.execvp(argv[0], argv)

inputs, control = [0, fd, 3], b""
while True:
    ready, _, _ = select.select(inputs, [], [])
    if fd in ready:
        try:
            chunk = os.read(fd, 65536)
        except OSError:  # EIO: the program closed the terminal
            chunk = b""
        if not chunk:
            break
        os.write(1, chunk)
    if 0 in ready:
        data = os.read(0, 65536)
        if data:
            while data:
                data = data[os.write(fd, data):]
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
