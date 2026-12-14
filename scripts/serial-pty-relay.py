# A pseudo-terminal, held open, relaying bytes between its master end and this
# process's own pipes. The slave path is announced on stderr so that stdout
# carries nothing but the cable's own traffic.
import os, pty, sys, threading, tty

master, slave = pty.openpty()
tty.setraw(master)
tty.setraw(slave)
sys.stderr.write(os.ttyname(slave) + "\n")
sys.stderr.flush()

def into_the_cable():
    while True:
        byte = sys.stdin.buffer.read(1)
        if not byte:
            break
        os.write(master, byte)

threading.Thread(target=into_the_cable, daemon=True).start()

while True:
    try:
        heard = os.read(master, 1024)
    except OSError:
        break
    if not heard:
        break
    sys.stdout.buffer.write(heard)
    sys.stdout.buffer.flush()
