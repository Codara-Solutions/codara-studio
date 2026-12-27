# Sourced by sandbox.sh and electron.sh: the file system untrusted t3code code
# sees. The system is read-only; every home, temp, mount and session folder
# (D-Bus, keyring, Wayland) is empty. It can write only inside home, repo and
# profile-template. Those are mount points, so it cannot replace them with
# links, but anything below them may be a planted link or git config: the host
# must only touch their contents through sandbox.sh. $T itself and control,
# where the host writes, stay out of its reach.
T="${T3CODE_BENCH_DIR:?set T3CODE_BENCH_DIR}"
MOUNTS=(--ro-bind / / --dev /dev --proc /proc)
for dir in /home /root /tmp /var/tmp /run/user /mnt /media /srv ~; do
  if [ -d "$dir" ] && [ "$dir" != / ]; then MOUNTS+=(--tmpfs "$dir"); fi
done
for dir in home repo profile-template; do MOUNTS+=(--bind "$T/$dir" "$T/$dir"); done
for dir in node control; do MOUNTS+=(--ro-bind "$T/$dir" "$T/$dir"); done
