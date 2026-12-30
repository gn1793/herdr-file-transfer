# Fixed support code shared by the legacy channel and rsync workers. No files
# are installed by the SSH bootstrap. Keep identity compatible with saved plans.
use strict;
use warnings;
use utf8;
use JSON::PP ();
use Sys::Hostname ();
use Digest::SHA ();
use Time::HiRes ();
use Fcntl ();
use Cwd ();
use Encode ();
sub endpoint_identity {
    my $uid = $>;
    my ($user, $home) = (getpwuid($uid))[0,7];
    my $host = Sys::Hostname::hostname();
    my @s = stat($home);
    die "Identity unavailable\n" unless @s && defined $user && defined $host;
    my @pieces = ("'$host'", "'$user'", $uid, @s[0,1]);
    for my $marker (qw(/etc/machine-id /proc/sys/kernel/random/boot_id)) {
        if (open(my $f, '<:raw', $marker)) {
            my $data = ''; read($f,$data,128); close $f;
            $data =~ s/^\s+|\s+$//g;
            push @pieces, "'$data'";
        }
    }
    return {id=>Digest::SHA::sha256_hex('['.join(', ',@pieces).']'),user=>$user};
}
sub ft_seconds_stamp {
    my $value=sprintf('%.9f',shift);
    $value =~ s/\.//;
    return $value;
}
sub file_meta {
    my ($name,$follow)=@_;
    utf8::encode($name) if !ref($name) && utf8::is_utf8($name);
    my @s=($follow || ref($name)) ? Time::HiRes::stat($name) : Time::HiRes::lstat($name);
    return undef unless @s;
    my ($dev,$ino,$mode,$links,$uid,$bytes,$mt,$ct)=@s[0,1,2,3,4,7,9,10];
    my $dir=Fcntl::S_ISDIR($mode);
    my $file=Fcntl::S_ISREG($mode);
    return {dev=>$dev,ino=>$ino,uid=>$uid,nlink=>$links,mode=>($mode & 07777),
        size=>$dir?0:$bytes,mtime=>$mt,
        dir=>$dir?JSON::PP::true:JSON::PP::false,
        link=>Fcntl::S_ISLNK($mode)?JSON::PP::true:JSON::PP::false,
        special=>!($dir || $file)?JSON::PP::true:JSON::PP::false,
        stamp=>join(':',$dev,$ino,$bytes,ft_seconds_stamp($mt),ft_seconds_stamp($ct))};
}
my $ft_gnu_stat;
sub ft_precise_stat {
    return 0 unless $^O eq 'linux' && -x '/usr/bin/stat';
    return $ft_gnu_stat if defined $ft_gnu_stat;
    local $ENV{LC_ALL}='C';
    $ft_gnu_stat=0;
    open(my $p,'-|','/usr/bin/stat','-c','%.9Y %.9Z','--','/') or return 0;
    my $sample=<$p>;
    $ft_gnu_stat=1 if close($p) && defined($sample) && $sample =~ /\A-?\d+\.\d{9} -?\d+\.\d{9}\s*\z/;
    return $ft_gnu_stat;
}
sub exact_meta {
    my ($name,$follow)=@_;
    utf8::encode($name) if !ref($name) && utf8::is_utf8($name);
    my $s=file_meta($name,$follow);
    return $s unless $s && !ref($name) && ft_precise_stat();
    local $ENV{LC_ALL}='C';
    open(my $p,'-|','/usr/bin/stat',($follow?('-L'):()),'-c','%d %i %s %.9Y %.9Z','--',$name)
        or die "File metadata unavailable\n";
    my $line=<$p>;
    close($p) or die "File metadata unavailable\n";
    die "File changed\n" unless defined($line) && $line =~ /\A(\d+) (\d+) (\d+) (-?\d+)\.(\d{9}) (-?\d+)\.(\d{9})\s*\z/;
    my ($dev,$ino,$bytes,$mt,$mn,$ct,$cn)=($1,$2,$3,$4,$5,$6,$7);
    die "File changed\n" if $s->{dev} ne $dev || $s->{ino} ne $ino || (!$s->{dir} && $s->{size}!=$bytes);
    $s->{stamp}=join(':',$dev,$ino,$bytes,$mt.$mn,$ct.$cn);
    return $s;
}
sub ft_canonical {
    my ($path)=@_;
    utf8::encode($path) if utf8::is_utf8($path);
    die "Invalid absolute path\n" unless defined($path) && $path =~ m{\A/} && $path !~ m{(?:^|/)\.\.(?:/|$)|\0};
    my $p=Cwd::realpath($path);
    die "Path unavailable\n" unless defined $p;
    return utf8::is_utf8($p)?$p:Encode::decode('UTF-8',$p,Encode::FB_CROAK());
}
sub check_endpoint {
    my ($req)=@_;
    my $out=endpoint_identity();
    die "Endpoint identity changed\n" if $req->{expected} && $req->{expected} ne $out->{id};
    if (defined $req->{dest}) {
        my $dest=$req->{dest};
        utf8::encode($dest) if utf8::is_utf8($dest);
        die "Destination unavailable\n" unless -d $dest && !-l $dest && -w $dest && -x $dest;
        $out->{dest}=ft_canonical($dest);
    }
    if ($req->{sources}) {
        $out->{sources}=[];
        for my $source (@{$req->{sources}}) {
            my $path=$source;
            utf8::encode($path) if utf8::is_utf8($path);
            my $s=exact_meta($path,0);
            die "Source unavailable\n" unless $s && -r $path;
            die "Link or special file\n" if $s->{link} || $s->{special};
            push @{$out->{sources}}, {path=>ft_canonical($path),map {$_=>$s->{$_}} qw(dir size mtime stamp)};
        }
    }
    return $out;
}
1;
