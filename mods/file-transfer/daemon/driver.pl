# Line-delimited JSON RPC. Only the supervisor that started a transfer may
# signal it. There is no endpoint for general commands or shell strings.
use strict;
use warnings;
use utf8;
use JSON::PP ();
use MIME::Base64 ();
use File::Spec ();
use IO::Handle ();
use Fcntl ();
use Socket ();
use IPC::Open3 ();
use IO::Select ();
use Symbol ();
use POSIX ();
use Errno ();
my $ft_json=JSON::PP->new->utf8->canonical(1);
binmode STDIN, ':raw';
binmode STDOUT, ':raw';
STDOUT->autoflush(1);
umask 0077;

sub ft_ssh_check {
    my (@args)=@_;
    my $error=Symbol::gensym();
    my ($in,$out);
    my $pid=IPC::Open3::open3($in,$out,$error,rs_ssh_args(),@args);
    close $in;
    my $reader=IO::Select->new($error,$out);
    my ($stdout,$stderr)=('','');
    my $deadline=Time::HiRes::time()+15;
    eval {
        while($reader->count) {
            my $remain=$deadline-Time::HiRes::time();
            die "Probe timeout\n" if $remain<=0;
            for my $h ($reader->can_read($remain)) {
                my $len=sysread($h,my $buf,16384);
                die "Probe failed\n" unless defined $len;
                if (!$len) { $reader->remove($h); close $h; next }
                if ($h==$out) { $stdout.=$buf } else { $stderr.=$buf }
                die "Probe too long\n" if length($stdout)+length($stderr)>1048576;
            }
        }
        while (waitpid($pid,POSIX::WNOHANG())==0) {
            die "Probe timeout\n" if Time::HiRes::time()>$deadline;
            Time::HiRes::sleep(0.01);
        }
        1;
    } or do {
        kill 'KILL',$pid;
        waitpid($pid,0);
        return (255,'','');
    };
    return ($?,$stdout,$stderr);
}

sub ft_address {
    my ($ip)=@_;
    my $v4=Socket::inet_pton(Socket::AF_INET(),$ip);
    if (!$v4) {
        my $v6=Socket::inet_pton(Socket::AF_INET6(),$ip) or return 0;
        return 0 if $v6 eq ("\0"x16) || $v6 eq ("\0"x15)."\1";
        return 1 unless substr($v6,0,12) eq ("\0"x10)."\xff\xff";
        $v4=substr($v6,12);
    }
    return ord(substr($v4,0,1))!=127 && $v4 ne ("\0"x4);
}

sub ft_hop {
    my ($req)=@_;
    my $name=$req->{peer};
    die "Invalid peer\n" unless defined($name) && $name =~ /\A[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}\z/;
    my $no=sub {return {ok=>JSON::PP::false,reason=>$_[0]}};
    my $fatal=sub {return {fatal=>JSON::PP::true,reason=>$_[0]}};
    my ($code,$out,$err)=ft_ssh_check('-G','--',$name);
    return $no->('SSH 별칭 확인 실패') if $code;
    my %opt;
    for my $line (split /\n/,$out) {
        $opt{$1}=$2 if $line =~ /\A(user|hostname|proxycommand|proxyjump)\s+(.+)\z/;
    }
    return $fatal->('상대 SSH 로그인 계정 불일치') if ($opt{user}//'') ne $req->{user};
    for my $key (qw(proxyjump proxycommand)) {
        return $no->('경로 미확인 (SSH 점프 또는 프록시)') if ($opt{$key}//'none') ne 'none';
    }
    my $host=lc($opt{hostname}//'');
    $host =~ s/\.+$//;
    return $no->('경로 미확인 (로컬 터널)') if !$host || $host =~ /^(?:localhost(?:\.localdomain)?$|127\.|::1$|0\.0\.0\.0$)/;
    # Immutable bootstrap; no file name, alias or user-controlled code embedded.
    my $payload=MIME::Base64::encode_base64($main::identity_code . <<'PEER','');
my $identity=endpoint_identity();
$identity->{connection}=$ENV{SSH_CONNECTION}//'';
print JSON::PP::encode_json($identity),"\n";
PEER
    my $cmd=q{perl -MMIME::Base64 -e 'eval decode_base64(shift); die $@ if $@' -- }.$payload;
    ($code,$out,$err)=ft_ssh_check('--',$name,$cmd);
    if ($code) {
        return $fatal->('호스트 키 변경 감지. 인증 중단') if $err =~ /identification has changed|offending |dns spoofing|key has changed/i;
        return $no->('호스트 키 미등록 또는 확인 불가') if $err =~ /host key/i;
        return $no->('SSH 인증 거부') if $err =~ /permission denied/i;
        return $no->('SSH 연결 또는 상대 노드 확인 실패');
    }
    my $peer=eval {JSON::PP::decode_json($out)};
    return $fatal->('대상 서버 또는 계정 신원 불일치') unless ref($peer) eq 'HASH' &&
        ($peer->{id}//'') eq $req->{expectedPeer} && ($peer->{user}//'') eq $req->{user};
    my @addr=split /\s+/,$peer->{connection}//'';
    return $no->('경로 미확인 (SSH 연결 주소)') unless @addr==4 && ft_address($addr[0]) && ft_address($addr[2]);
    return {ok=>JSON::PP::true};
}

sub ft_dispatch {
    my ($req)=@_;
    my $op=$req->{op}//'';
    die "Endpoint identity changed\n" if $req->{expected} && endpoint_identity()->{id} ne $req->{expected};
    if ($op eq 'probe') {
        my $info=check_endpoint($req);
        return $info if $req->{metadataOnly};
        return {%$info,%{probe_rsync()}};
    }
    if ($op eq 'hop') {
        my $result=eval {ft_hop($req)};
        return $result || {ok=>JSON::PP::false,reason=>'SSH 상대 노드 사전 확인 불가'};
    }
    if ($op =~ /\A(?:run|stop|status)\z/) {
        return run_rsync($req, sub { print $ft_json->encode({progress=>$_[0]}),"\n"; });
    }
    return handle($req) if $op =~ /\A(?:scan|inspect|hash|prepare|cleanup)\z/;
    die "Invalid operation\n" unless $op eq 'receipt' || $op eq 'commit';
    die "Invalid receipt\n" unless ($req->{receipt}//'') =~ /\A[a-f0-9]{32}\z/;
    my $marker=File::Spec->catfile(File::Spec->tmpdir(),'herdr-receipt-'.$req->{receipt});
    if ($op eq 'receipt') {
        sysopen(my $f,$marker,Fcntl::O_RDONLY()|Fcntl::O_NOFOLLOW()|Fcntl::O_NONBLOCK()) or return {state=>'unknown'};
        my @s=stat $f;
        return {state=>'unknown'} unless -f $f && $s[3]==1 && $s[4]==$> && !($s[2]&077);
        my $state='';
        sysread($f,$state,12);
        return {state=>$state =~ /\A(?:done|failed|partial|cleanup)\z/?$state:'unknown'};
    }
    sysopen(my $file,$marker,Fcntl::O_WRONLY()|Fcntl::O_EXCL()|Fcntl::O_CREAT()|Fcntl::O_NOFOLLOW(),0600)
        or die "Receipt unavailable\n";
    my $result=eval {handle($req)};
    my $failure=$@;
    my $out=!$failure?'done':$failure =~ /\APartial publication/?'partial':
        $failure =~ /\APublished cleanup incomplete/?'cleanup':'failed';
    syswrite($file,$out)==length($out) && $file->sync && close($file) or die "Receipt unavailable\n";
    die $failure if $failure;
    return $result;
}

sub ft_error {
    my ($message,$code)=@_;
    return '링크 또는 특수 파일 거절' if $message =~ /^Link or special/;
    return '디스크 공간 부족' if $code==Errno::ENOSPC();
    return '읽기 또는 쓰기 권한 부족' if $code==Errno::EACCES() || $code==Errno::EPERM();
    return '대상 충돌' if $code==Errno::EEXIST();
    return '심볼릭 링크 또는 경로 유형 오류' if $code==Errno::ELOOP() || $code==Errno::ENOTDIR();
    chomp $message;
    return $message if $message =~ /\A[A-Za-z0-9 .()_-]{1,86}\z/;
    return '파일 작업 실패. 원본과 대상 상태를 확인하세요.';
}

while (1) {
    my $line=<STDIN>;
    last unless defined $line;
    my $req;
    local $!=0;
    my $res=eval {
        $req=$ft_json->decode($line);
        die "Invalid operation\n" unless ref($req) eq 'HASH';
        {result=>ft_dispatch($req)};
    };
    my ($failure,$code)=($@,0+$!);
    $res={error=>ft_error($failure,$code)} if $failure;
    print $ft_json->encode($res),"\n";
    last unless ref($req) eq 'HASH' && $req->{session} && ($req->{op}//'') !~ /\A(?:run|stop|status)\z/;
}
1;
