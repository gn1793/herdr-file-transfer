# rsync owns the byte stream. The controller and peer retain independent
# completion records, and only the process that forked a child may signal it.
use strict;
use warnings;
use utf8;
use JSON::PP ();
use MIME::Base64 ();
use File::Spec ();
use IO::Handle ();
use IO::Select ();
use Fcntl qw(:DEFAULT :flock :mode);
use POSIX ();
use Time::HiRes ();
our $identity_code;

sub rs_ssh_args {
    return qw(ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no
              -o ForwardAgent=no -o ConnectTimeout=10 -o ClearAllForwardings=yes
              -o ControlMaster=no -o ControlPath=none -o ServerAliveInterval=15
              -o ServerAliveCountMax=3);
}

sub _rs_clock { Time::HiRes::clock_gettime(Time::HiRes::CLOCK_MONOTONIC()) }

sub _rs_exec {
    my ($argv) = @_;
    # Never inherit rsync transport overrides, extra options or passwords.
    delete @ENV{grep { /\ARSYNC_/ } keys %ENV};
    $ENV{LANG} = $ENV{LC_ALL} = 'C';
    $SIG{$_} = 'DEFAULT' for qw(INT TERM PIPE HUP USR1);
    defined(POSIX::setsid()) or POSIX::_exit(125);
    exec { $argv->[0] } @$argv or POSIX::_exit(127);
}

sub _rs_wait {
    my ($pid, $block) = @_;
    while (1) {
        my $r = waitpid($pid, $block ? 0 : POSIX::WNOHANG());
        next if $r == -1 && $!{EINTR};
        die "wait failed\n" if $r < 0;
        return undef unless $r;
        my $status = $?;
        return ($status & 127) ? -($status & 127) : ($status >> 8);
    }
}

sub _rs_capture {
    my ($path, $flag) = @_;
    pipe(my $reader, my $writer) or die "pipe\n";
    my $pid = fork();
    die "fork\n" unless defined $pid;
    if (!$pid) {
        close $reader;
        open(STDIN, '<', '/dev/null') && open(STDERR, '>', '/dev/null') &&
            open(STDOUT, '>&', $writer) or POSIX::_exit(125);
        close $writer;
        _rs_exec([$path, $flag]);
    }
    close $writer;
    my ($bytes, $code) = ('', undef);
    my $deadline = _rs_clock() + 5;
    my $read = IO::Select->new($reader);
    my $ok = eval {
        while ($read->count || !defined $code) {
            die "probe timeout\n" if _rs_clock() > $deadline;
            if ($read->count && $read->can_read(0.1)) {
                my $n = sysread($reader, my $chunk, 65536);
                next if !defined($n) && $!{EINTR};
                die "read\n" unless defined $n;
                if (!$n) { $read->remove($reader); close $reader }
                else { $bytes .= $chunk; die "probe too long\n" if length($bytes)>1048576 }
            }
            $code = _rs_wait($pid, 0) unless defined $code;
            Time::HiRes::sleep(0.005) if !$read->count && !defined $code;
        }
        1;
    };
    if (!defined $code) {
        kill('KILL', -$pid) || kill('KILL', $pid);
        _rs_wait($pid, 1);
    }
    die "probe failed\n" if !$ok || $code;
    return $bytes;
}

sub probe_rsync {
    my @found = map { "$_/rsync" } grep { m{\A/} && -f "$_/rsync" && -x _ } split /:/, ($ENV{PATH} // '');
    my %seen;
    my $reason = 'rsync 실행 파일 없음';
    my $version = '';
    for my $path ($ENV{HERDR_RSYNC}, $found[0],
                  '/opt/homebrew/bin/rsync','/usr/local/bin/rsync','/usr/bin/rsync') {
        next unless defined $path && $path =~ m{\A/} && !$seen{$path}++ && -f $path && -x _;
        my ($banner,$help) = eval { (_rs_capture($path,'--version'),_rs_capture($path,'--help')) };
        if ($@) { $reason='rsync 버전·옵션 확인 실패'; next }
        ($version) = $banner =~ /^rsync\s+version\s+(\d+\.\d+(?:\.\d+)?)/m;
        $version //= '';
        my ($major, $minor) = split /\./, $version;
        if (!$version || $major < 3 || ($major == 3 && $minor < 1) ||
            $help !~ /--(?:protect|secluded)-args/ ||
            grep { index($help, $_) < 0 } qw(--partial-dir --info --files-from --from0 --outbuf --stats)) {
            $reason = 'rsync 3.1 이상과 -s, --from0, --info=progress2 지원 필요';
            next;
        }
        return {path=>$path,version=>$version,ok=>JSON::PP::true,reason=>''};
    }
    return {path=>'',version=>$version,ok=>JSON::PP::false,reason=>$reason};
}

# The remote shell gets only fixed code and base64 tokens. No caller path or
# file list is interpolated. Verify the endpoint again on the DATA connection.
my $rs_peer = <<'HERDR_RSYNC_PEER';
use strict;
use warnings;
use JSON::PP ();
use File::Spec ();
use Fcntl qw(:DEFAULT :flock :mode);
use POSIX ();
use Time::HiRes ();
use IO::Handle ();
sub _herdr_peer {
    my ($expected,$binary,$id) = @{ JSON::PP::decode_json(MIME::Base64::decode_base64(shift @ARGV)) };
    if (endpoint_identity()->{id} ne $expected) {
        print STDERR "HERDR_ID_MISMATCH\n";
        return 92;
    }
    if (!@ARGV || $ARGV[0] ne '--server' || !-f $binary || !-x _) {
        print STDERR "HERDR_BAD_RSYNC\n";
        return 93;
    }
    return 94 unless $id =~ /\A[0-9a-f]{32}\z/;
    my $root = File::Spec->catdir(File::Spec->tmpdir, "herdr-rsync-$<");
    mkdir($root,0700) or $!{EEXIST} or return 94;
    my @st=lstat($root);
    return 94 unless @st && S_ISDIR($st[2]) && $st[4]==$< && !($st[2]&077);
    my $file="$root/peer-$id";
    my $stop=0;
    $SIG{$_}=sub { $stop=1 } for qw(HUP TERM INT USR1);
    sysopen(my $state,$file,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600) or die "open\n";
    flock($state,LOCK_EX) or die "lock\n";
    my $pid=fork();
    die "fork\n" unless defined $pid;
    if (!$pid) {
        close $state;
        $SIG{$_}='DEFAULT' for qw(HUP TERM INT PIPE USR1);
        defined(POSIX::setsid()) or POSIX::_exit(125);
        delete @ENV{grep { /\ARSYNC_/ } keys %ENV};
        $ENV{LC_ALL}=$ENV{LANG}='C';
        exec { $binary } $binary,@ARGV or POSIX::_exit(127);
    }
    my ($status,$deadline);
    while (1) {
        my $w=waitpid($pid,POSIX::WNOHANG());
        next if $w<0 && $!{EINTR};
        die "wait\n" if $w<0;
        if ($w) { $status=$?; last }
        $stop ||= -e "$file.stop";
        if ($stop && !defined $deadline) {
            kill 'INT',$pid;
            $deadline=Time::HiRes::clock_gettime(Time::HiRes::CLOCK_MONOTONIC())+5;
        } elsif ($stop && Time::HiRes::clock_gettime(Time::HiRes::CLOCK_MONOTONIC()) >= $deadline) {
            kill('KILL',-$pid) || kill('KILL',$pid);
        }
        Time::HiRes::sleep(0.05);
    }
    my $code=($status & 127) ? -($status & 127) : ($status >> 8);
    my $record={state=>($stop?'stopped':$code?'failed':'done'),code=>$code,
                reason=>'',matchedBytes=>0,literalBytes=>0};
    print {$state} JSON::PP::encode_json($record) or die "record\n";
    $state->flush && $state->sync && close($state) or die "sync\n";
    return abs($code);
}
my $code=eval { _herdr_peer() };
if ($@) { print STDERR "HERDR_PEER_ERROR\n"; exit 95 }
exit $code;
HERDR_RSYNC_PEER

sub _rs_peer_command {
    my ($req,$path)=@_;
    my $expected=$req->{expectedPeer};
    die "invalid peer fingerprint\n" unless defined($expected) &&
        $expected =~ /\A[a-f0-9]{64}\z/ && $req->{runId} =~ /\A[a-f0-9]{32}\z/ && $identity_code;
    my $data=JSON::PP::encode_json([$expected,$path,$req->{runId}]);
    my $code=$identity_code."\n".$rs_peer;
    utf8::encode($code) if utf8::is_utf8($code);
    return join ' ', q{perl -MMIME::Base64 -e 'eval decode_base64(shift); die $@ if $@' --},
        MIME::Base64::encode_base64($code,''),MIME::Base64::encode_base64($data,'');
}

sub _rs_args {
    my ($req,$binary)=@_;
    my @args=($binary,qw(-td --no-recursive -s --files-from=- --from0 --checksum
        --no-whole-file --partial-dir=.rsync-partial), '--info=progress2,name0','--outbuf=N','--stats');
    my ($src,$dst)=@$req{qw(src dst)};
    for ($src,$dst) {
        die "absolute paths required\n" unless defined($_) && !ref($_) && m{\A/} &&
            !/\0/ && !m{(?:\A|/)\.\.(?:/|\z)};
        s{/*\z}{/};
    }
    if (defined(my $peer=$req->{peer})) {
        my $path=$req->{peerPath} // '';
        die "invalid peer\n" unless $peer =~ /\A(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9_][A-Za-z0-9_.-]*\z/
            && $path =~ m{\A(?:/[A-Za-z0-9_.+-]+)*/rsync\z} && !($path =~ m{(?:^|/)\.\.(?:/|$)});
        die "remote pattern\n" if ($req->{pull} ? $src : $dst) =~ /[*?\[]/;
        push @args, '--rsh='.join(' ',rs_ssh_args()), '--rsync-path='._rs_peer_command($req,$path);
        if ($req->{pull}) { $src="$peer:$src" } else { $dst="$peer:$dst" }
    }
    die "empty file list\n" unless ref($req->{rels}) eq 'ARRAY' && @{$req->{rels}};
    my $names='';
    for my $rel (@{$req->{rels}}) {
        die "invalid relative path\n" unless defined($rel) && !ref($rel) && length($rel)
            && $rel !~ /\0/ && !grep { $_ eq '' || $_ eq '.' || $_ eq '..' || $_ eq '.rsync-partial' } split m{/},$rel,-1;
        # Prefix ./ for names beginning with # or ; in a --files-from list.
        $names.="./$rel\0";
    }
    utf8::encode($_) for ($src,$dst,$names);
    return ([@args,'--',$src,$dst], $names);
}

sub _rs_feed {
    my ($p,$chunk,$emit)=@_;
    my @lines=split /[\r\n]/, ($p->{pending}//'').$chunk, -1;
    $p->{pending}=pop(@lines) // '';
    substr($p->{pending},0,-2048,'') if length($p->{pending})>2048;
    for my $line (@lines) {
        if ($line =~ /^\s*([0-9][0-9,. ]*)(B?)\s+[0-9]+%\s+([0-9]+(?:[.,][0-9]+)?)\s*([KMGTPE]?)(i?)B\/s/i) {
            my ($count,$bytes,$rate,$unit,$iec)=($1,$2,$3,$4,$5);
            $count =~ s/\D//g;
            $rate =~ tr/,/./;
            my $power = $unit ? index(' KMGTPE',uc $unit) : 0;
            my $base = $bytes && !$iec ? 1000 : 1024;
            $emit->({bytes=>0+$count,speedBps=>int($rate*$base**$power)});
        } elsif ($line =~ /^(Matched|Literal) data:\s*([0-9,. ]+)/) {
            my ($label,$count)=($1,$2);
            $count =~ s/\D//g;
            $p->{lc $label}=0+$count if length $count;
        }
    }
}

sub _rs_result {
    my ($state,$code,$reason,$stats)=@_;
    return {state=>$state//'unknown', code=>$code // -1, reason=>$reason//'실행 상태 미확인',
            matchedBytes=>$stats->{matched}//0, literalBytes=>$stats->{literal}//0};
}

sub _rs_error {
    my ($code,$text)=@_;
    for my $pair (
        ['HERDR_ID_MISMATCH','대상 서버 또는 계정 신원 불일치'],
        ['HERDR_BAD_RSYNC','상대 rsync 경로 또는 실행 권한 오류'],
        ['HERDR_PEER_ERROR','상대 서버 작업 시작·기록 오류'],
        ['host identification has changed','SSH 호스트 키 변경 감지 · 중단'],
        ['host key verification failed','SSH 호스트 키 신뢰 상태 수동 확인 필요'],
        ['permission denied','SSH 인증 또는 파일 접근 권한 거부'],
        ['no space left','대상 디스크 공간 부족'],
        ['disk quota exceeded','대상 디스크 할당량 초과'],
        ['read-only file system','대상 파일 시스템이 읽기 전용입니다']
    ) {
        return $pair->[1] if index(lc $text,lc $pair->[0])>=0;
    }
    my %errors=(23=>'rsync 부분 전송 오류',24=>'원본 파일이 사라짐',255=>'SSH 연결 끊김',
                10=>'소켓 오류',12=>'프로토콜 연결 끊김',30=>'입출력 시간 초과',35=>'연결 시간 초과');
    return $errors{$code} // "rsync 오류 $code";
}

sub _rs_supervise {
    my ($req,$emit,$cancelled)=@_;
    my $probe=probe_rsync();
    return _rs_result('failed',-1,$probe->{reason}) unless $probe->{ok};
    return _rs_result('failed',-1,'rsync 실행 경로 변경')
        if defined($req->{ownerPath}) && $req->{ownerPath} ne $probe->{path};
    my ($argv,$names)=eval { _rs_args($req,$probe->{path}) };
    return _rs_result('failed',-1,'지원하지 않는 별칭·실행 경로 또는 파일 이름') if $@;
    # Only a stop before fork proves that no peer could have started.
    return {%{_rs_result('stopped',-1,'전송 시작 전 중단')},peerStarted=>JSON::PP::false}
        if $cancelled->() || IO::Select->new(\*STDIN)->can_read(0);
    pipe(my $input,my $send) && pipe(my $out,my $output) && pipe(my $err,my $error) or die "pipe\n";
    $send->blocking(0);
    my $pid=fork();
    die "fork\n" unless defined $pid;
    if (!$pid) {
        close $send; close $out; close $err;
        open(STDIN,'<&',$input) && open(STDOUT,'>&',$output) && open(STDERR,'>&',$error) or POSIX::_exit(125);
        close $input; close $output; close $error;
        _rs_exec($argv);
    }
    close $input; close $output; close $error;
    local $SIG{PIPE}='IGNORE';
    my $read=IO::Select->new(\*STDIN,$out,$err);
    my $write=IO::Select->new($send);
    my ($pos,$stats,$tail)=(0,{},'');
    my ($deadline,$code);
    my $ok=eval {
        # Drain both output pipes while streaming the NUL list, even on
        # cancellation. A closed control pipe is a request to stop too.
        while ($read->count > (defined($deadline)?0:1) || !defined($code)) {
            $code=_rs_wait($pid,0) unless defined $code;
            my $open=$read->count > (defined($deadline)?0:1);
            last if !$open && defined $code;
            my ($in,$w)=IO::Select->select($read,$write,undef,$open?0.10:0.005);
            # Timeout or an interrupted select returns the empty list.
            $in //= [];
            $w //= [];
            if (!defined($deadline) && ($cancelled->() || grep { $_ == \*STDIN } @$in)) {
                $deadline=_rs_clock()+5;
                $read->remove(\*STDIN);
                if ($write->count) { $write->remove($send); close $send }
                kill 'INT',$pid unless defined $code;
            }
            if (defined($deadline) && !defined($code) && _rs_clock()>=$deadline) {
                kill('KILL',-$pid) || kill('KILL',$pid);
            }
            for my $handle (@$in) {
                next if $handle == \*STDIN;
                my $n=sysread($handle,my $chunk,65536);
                next if !defined($n) && ($!{EINTR} || $!{EAGAIN});
                die "read\n" unless defined $n;
                if (!$n) { $read->remove($handle); close $handle; next }
                if ($handle==$out) { _rs_feed($stats,$chunk,$emit) unless defined $deadline }
                else {
                    $tail.=$chunk;
                    substr($tail,0,-8192,'') if length($tail)>8192;
                }
            }
            if (!defined($deadline) && @$w) {
                my $n=syswrite($send,$names,65536,$pos);
                next if !defined($n) && ($!{EAGAIN} || $!{EINTR});
                die "write\n" if !defined($n) && !$!{EPIPE};
                $pos+=$n // 0;
                if (!$n || $pos==length($names)) { $write->remove($send); close $send }
            }
        }
        _rs_feed($stats,"\n",$emit) unless defined $deadline;
        1;
    };
    if (!defined $code) {
        kill('KILL',-$pid) || kill('KILL',$pid);
        _rs_wait($pid,1);
    }
    return _rs_result() unless $ok;
    if (defined $deadline) {
        return _rs_result('unknown',$code,'강제 종료 · 상대 상태 미확인',$stats)
            if $req->{peer} && $code == -9;
        return _rs_result('stopped',$code,'전송 중단',$stats);
    }
    return _rs_result('done',0,'',$stats) unless $code;
    my $uncertain=$req->{peer} && $code =~ /\A(?:10|12|30|35|255)\z/ && $tail !~ /HERDR_(?:ID_MISMATCH|BAD_RSYNC)/;
    return _rs_result($uncertain?'unknown':'failed',$code,_rs_error($code,$tail),$stats);
}

sub _rs_worker {
    my ($req,$emit)=@_;
    my $id=$req->{runId}//'';
    my $op=$req->{op}//'';
    return _rs_result() unless $op =~ /\A(?:run|stop|status)\z/ && $id =~ /\A[a-f0-9]{32}\z/;
    my $run=$op eq 'run';
    my $root=File::Spec->catdir(File::Spec->tmpdir, "herdr-rsync-$<");
    if ($run) { mkdir($root,0700) or $!{EEXIST} or return _rs_result() }
    my @st=lstat($root);
    return _rs_result() unless @st && S_ISDIR($st[2]) && $st[4]==$< && !($st[2]&077);
    my $file="$root/".(!$run && $req->{peerStatus}?'peer-':'').$id;
    my $flags=($run?(O_RDWR|O_CREAT|O_EXCL):O_RDONLY)|O_NOFOLLOW|O_NONBLOCK;
    sysopen(my $state,$file,$flags,0600) or return _rs_result();
    my @info=stat($state);
    return _rs_result() unless @info && S_ISREG($info[2]) && $info[3]==1 && $info[4]==$< && !($info[2]&077);
    if (!$run) {
        if (!flock($state,LOCK_SH|LOCK_NB)) {
            return _rs_result() unless $!{EWOULDBLOCK} || $!{EAGAIN};
            if ($op eq 'stop') {
                if (sysopen(my $stop,"$file.stop",O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600)) { close $stop }
                elsif (!$!{EEXIST}) { return _rs_result() }
            }
            return _rs_result('running',-1, $op eq 'stop'?'중단 요청':'전송 중');
        }
        # A stale empty record does not prove a successful transfer.
        my $size=sysread($state,my $bytes,4097);
        return _rs_result() unless $size && $size<=4096;
        my $record=JSON::PP::decode_json($bytes);
        return _rs_result() unless ref($record) eq 'HASH' && ($record->{state}//'') =~ /\A(?:done|stopped|unknown|failed)\z/;
        return $record;
    }
    flock($state,LOCK_EX) or return _rs_result();
    my $requested=0;
    local @SIG{qw(HUP TERM INT)}=map { sub { $requested=1 } } 1..3;
    local $SIG{PIPE}='IGNORE';
    my $outcome=_rs_supervise($req,$emit,sub { $requested || -e "$file.stop" });
    print {$state} JSON::PP::encode_json($outcome) or die "record\n";
    $state->flush && $state->sync && close($state) or die "sync\n";
    return $outcome;
}

sub run_rsync {
    my ($req,$emit)=@_;
    my $result=eval { _rs_worker($req,$emit) };
    return $@ ? _rs_result() : $result;
}
1;
