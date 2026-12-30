# Fixed Linux peer, supplied as constant code to bash. No paths on the command
# line, no installed files. Input records are newline terminated. The only raw
# payload is a block of exactly N bytes, transferred by GNU dd.
set -o pipefail
export LC_ALL=C
umask 077
unsupported() { printf 'UNSUPPORTED\n'; exit 0; }
fail() { printf 'ERR %s\n' "$1"; exit 1; }
[[ $OSTYPE == linux* && -d /proc/self/fd ]] || unsupported
for tool in dd stat base64 sha256sum realpath getent find head touch mv ln chmod rm hostname; do
    command -v "$tool" >/dev/null || unsupported
done
[[ $(dd --version) == *GNU* && $(stat --version) == *GNU* && $(find --version) == *GNU* ]] || unsupported
dd if=/dev/null of=/dev/null iflag=count_bytes,fullblock,nofollow,nonblock count=0 status=none || unsupported
# Match the established endpoint_identity() fingerprint for ordinary Linux
# names. Decline before any operation for environments we cannot represent.
host=$(hostname) || unsupported
account=$(id -un) || unsupported
[[ $host =~ ^[a-zA-Z0-9_.-]+$ && $account =~ ^[a-zA-Z0-9_.-]+$ ]] || unsupported
IFS=: read -r user _ uid _ _ home _ < <(getent passwd "$EUID")
[[ $uid == "$EUID" && $user == "$account" && $home == /* ]] || unsupported
read -r device inode < <(stat -Lc '%d %i' -- "$home") || unsupported
identity="['$host', '$account', $uid, $device, $inode"
for marker in /etc/machine-id /proc/sys/kernel/random/boot_id; do
    if [[ -r $marker ]]; then
        value=$(<"$marker")
        [[ $value =~ ^[a-fA-F0-9-]+$ ]] || unsupported
        identity+=", '$value'"
    fi
done
fingerprint=$(printf '%s]' "$identity" | sha256sum) || unsupported
printf 'HERDR1 %s %s\n' "${fingerprint%% *}" "$account"
# Each UTF-8 byte arrives as one hexadecimal escape. Never eval or split names.
decode() {
    [[ $1 == \\x2f* ]] || fail PATH
    printf -v decoded '%b' "$1"
    [[ $decoded == /* && $decoded != */../* && $decoded != */.. ]] || fail PATH
}
encode() { printf '%s' "$1" | base64 -w0; }
# Time fields have nanosecond precision so optimistic checks compose with the
# original preflight and resume checks. Refuse symlinks and non-regular files.
inspect() {
    local s
    s=$(stat -c '%d %i %s %.9Y %.9Z %f %h' -- "$1") || return 1
    read -r dev ino length mt ct attr links <<< "$s"
    [[ $attr =~ ^[a-fA-F0-9]+$ && $mt == *.* && $ct == *.* ]] || return 1
    kind=$((16#$attr & 0170000))
    owner="$dev:$ino"
    info="$s"
}
partial() {
    [[ ${1##*/} =~ ^\.[a-f0-9-]{36}\.herdr-part$ ]] || fail PATH
}
regular() {
    inspect "$1" && ((kind == 0100000 && links == 1)) || fail CHANGED
}
hashfile() {
    local value
    value=$(sha256sum < "$1") || fail HASH
    printf 'HASH %s\n' "${value%% *}"
}
while IFS=' ' read -r op token arg arg2 arg3 arg4 arg5; do
    if [[ $token == HOME ]]; then p=$home; else decode "$token"; p=$decoded; fi
    case $op in
        SRC|DST|STAT)
            if [[ $op == STAT && ! -e $p && ! -L $p ]]; then printf 'MISSING\n'; continue; fi
            inspect "$p" || fail STAT
            if [[ $op == STAT ]]; then printf 'STAT %s\n' "$info"; continue; fi
            if [[ $op == SRC ]]; then
                [[ -r $p ]] && ((kind == 0100000 || kind == 0040000)) || fail SOURCE
            else
                [[ -d $p && ! -L $p && -x $p && -w $p ]] || fail DEST
            fi
            canonical=$(realpath -ez -- "$p" | base64 -w0) || fail PATH
            printf 'PROBE %s %s\n' "$info" "$canonical"
            ;;
        LIST)
            [[ -d $p && -r $p && -x $p ]] || fail SOURCE
            # Use a native block pipeline for large directory listings. Limit
            # the count before encoding, and accept SIGPIPE only at the cap.
            printf 'LIST %s ' "$(encode "$p")"
            filters=()
            [[ $arg == 1 ]] || filters=('!' -name '.*')
            find -H "$p" -mindepth 1 -maxdepth 1 "${filters[@]}" -printf '%f\0%y\0%Y\0%s\0%T@\0%m\0' |
                head -z -n 30006 | base64 -w0
            rc=("${PIPESTATUS[@]}")
            (( (rc[0]==0 || rc[0]==141) && rc[1]==0 && rc[2]==0 )) || exit 1
            printf '\n'
            ;;
        GET)
            [[ $arg =~ ^[0-9]+$ && $arg2 =~ ^[0-9]+$ ]] || fail SIZE
            inspect "$p" && ((kind == 0100000 && length == arg+arg2)) || fail CHANGED
            before=$info
            printf 'GO %s\n' "$length"
            dd if="$p" iflag=count_bytes,skip_bytes,fullblock,nofollow,nonblock bs=256K count="$arg" skip="$arg2" status=none || exit 1
            inspect "$p" && [[ $before == "$info" ]] || fail CHANGED
            hashfile "$p"
            ;;
        PUT)
            partial "$p"
            [[ $arg =~ ^[0-9]+$ && $arg2 =~ ^[0-9]+$ && $arg3 =~ ^[0-9]+$ ]] || fail SIZE
            if [[ $arg4 == NEW ]]; then
                [[ $arg2 == 0 && ! -e $p && ! -L $p ]] || fail EXISTS
                set -C
                exec 7> "$p" || fail EXISTS
                set +C
            else
                regular "$p"
                [[ $owner == "$arg4" && $length == "$arg2" ]] || fail CHANGED
                exec 7>> "$p" || fail OPEN
            fi
            opened=$(stat -Lc '%d:%i' /proc/self/fd/7) || fail OPEN
            regular "$p"
            [[ $owner == "$opened" && $length == "$arg2" ]] || fail CHANGED
            printf 'GO %s\n' "$opened"
            dd iflag=count_bytes,fullblock bs=256K count="$arg" conv=fsync status=none >&7 || exit 1
            exec 7>&-
            regular "$p"
            [[ $owner == "$opened" ]] && ((length==arg+arg2)) || fail CHANGED
            if ((arg3>0)); then
                printf -v timestamp '%d.%03d' "$((arg3/1000))" "$((arg3%1000))"
                touch -hm -d "@$timestamp" -- "$p" || fail TIME
            fi
            regular "$p"
            [[ $owner == "$opened" ]] || fail CHANGED
            last_path=$p
            last_info=$info
            hashfile "$p"
            ;;
        HASH)
            inspect "$p" && ((kind == 0100000)) || fail CHANGED
            hashfile "$p"
            ;;
        FINISH)
            # ln succeeded, but the connection was lost before unlinking.
            partial "$p"
            decode "$arg"; dst=$decoded
            [[ $p != "$dst" && ${p%/*} == "${dst%/*}" ]] || fail CHANGED
            for name in "$dst" "$p"; do
                inspect "$name" && ((kind == 0100000 && links == 2)) && [[ $owner == "$arg2" ]] || fail CHANGED
            done
            rm -- "$p" || fail REMOVE
            printf 'OK\n'
            ;;
        DROP)
            partial "$p"
            regular "$p"; [[ $arg == "$owner" ]] || fail CHANGED
            rm -- "$p" || fail REMOVE
            printf 'OK\n'
            ;;
        PUBLISH)
            partial "$p"
            decode "$arg"; dst=$decoded
            regular "$p"
            [[ $p == "$last_path" && $info == "$last_info" ]] || fail CHANGED
            [[ $owner == "$arg2" && $arg3 == "$length" && $arg4 =~ ^[0-7]{3}$ && ${p%/*} == "${dst%/*}" ]] || fail CHANGED
            chmod "$arg4" -- "$p" || fail MODE
            if [[ $arg5 != NEW ]]; then
                inspect "$dst" && ((kind == 0100000)) || fail CHANGED
                [[ "$owner:$length:${mt/./}:${ct/./}" == "$arg5" ]] || fail CHANGED
                mv -fT -- "$p" "$dst" || fail PUBLISH
            else
                ln -T -- "$p" "$dst" || fail EXISTS
                rm -- "$p" || exit 1
            fi
            printf 'OK\n'
            ;;
        *) fail OP;;
    esac
done
