# Framed SSH/HC peer. identity.pl is prepended as fixed code. All user input
# arrives via stdin; file names never become command-line or shell arguments.
use strict;
use warnings;
use utf8;
use JSON::PP ();
use Digest::SHA ();
use Cwd ();
use Encode ();
use Fcntl qw(:DEFAULT :mode O_NOFOLLOW O_NONBLOCK);
use IO::Handle ();
use Time::HiRes ();
use File::Path ();
use File::Basename ();

binmode STDIN, ':raw';
binmode STDOUT, ':raw';
umask 0077;
my $block = 262144;

sub flag { $_[0] ? JSON::PP::true : JSON::PP::false }
sub text_path { Encode::decode('UTF-8', $_[0], Encode::FB_CROAK | Encode::LEAVE_SRC) }
sub byte_path {
    my ($p) = @_;
    die "Invalid path\n" if !defined($p) || ref($p) || $p !~ m{\A/} ||
        $p =~ m{\0|(?:\A|/)\.\.(?:/|\z)};
    return Encode::encode('UTF-8', $p, Encode::FB_CROAK | Encode::LEAVE_SRC);
}
sub count_bytes {
    my ($n) = @_;
    die "Invalid length\n" unless defined($n) && !ref($n) && $n =~ /\A[0-9]+\z/ && $n <= 9007199254740991;
    return 0+$n;
}
sub write_all {
    my ($fd, $data) = @_;
    my $offset = 0;
    while ($offset < length $data) {
        my $n = syswrite($fd, $data, length($data)-$offset, $offset);
        next if !defined($n) && $!{EINTR};
        die "Write failed\n" unless $n;
        $offset += $n;
    }
}
sub respond { write_all(\*STDOUT, JSON::PP::encode_json($_[0])."\n"); }
sub read_body {
    my ($input, $remaining, $consume) = @_;
    while ($remaining) {
        my $n = read($input, my $data, $remaining < $block ? $remaining : $block);
        next if !defined($n) && $!{EINTR};
        die "Incomplete transfer\n" unless $n;
        $consume->($data);
        $remaining -= $n;
    }
}
sub regular_open {
    my ($p, $flags, $private) = @_;
    sysopen(my $fh, $p, $flags | O_NOFOLLOW | O_NONBLOCK, 0600) or die "Open failed\n";
    binmode $fh, ':raw';
    my @s = stat $fh;
    die "Unsafe file\n" unless @s && S_ISREG($s[2]) && (!$private || $s[3] == 1);
    return ($fh, \@s);
}
sub verify_owner {
    my ($p, $owner, $size) = @_;
    my @s = lstat $p;
    die "Partial file changed\n" unless @s && S_ISREG($s[2]) && $s[3] == 1 &&
        "$s[0]:$s[1]" eq $owner && $s[7] == $size;
}
sub sha_file {
    my ($p) = @_;
    my ($fh, $s) = regular_open($p, O_RDONLY);
    my $h = Digest::SHA->new(256);
    read_body($fh, $s->[7], sub { $h->add($_[0]); });
    close $fh or die "Read failed\n";
    return $h->hexdigest;
}
sub directory_entries {
    my ($p, $hidden) = @_;
    opendir(my $dh,$p) or die "Read directory failed\n";
    my @items;
    my $truncated = 0;
    while (defined(my $name = readdir $dh)) {
        next if $name eq '.' || $name eq '..' || (!$hidden && $name =~ /^\./);
        if (@items >= 5000) { $truncated = 1; last; }
        my $child = "$p/$name";
        my $link = -l $child;
        my @s = Time::HiRes::stat($child);
        my $dir = @s && S_ISDIR($s[2]);
        @s = Time::HiRes::lstat($child) unless @s;
        push @items, { name=>text_path($name), dir=>flag($dir), targetDir=>flag($dir),
            link=>flag($link), size=>$dir || $link && !-e $child ? 0 : 0+($s[7] // 0),
            mtime=>int(($s[9] // 0)*1000) };
    }
    closedir $dh;
    return {path=>text_path($p), entries=>\@items, truncated=>flag($truncated)};
}
# GNU stat exposes exact nanoseconds so a Linux WALK can be compared with a
# later STAT from either channel. Bound argv and batch independent files.
sub precise_batch {
    my ($paths,$entries) = @_;
    return unless @$paths;
    local $ENV{LC_ALL} = 'C';
    open(my $reader,'-|','/usr/bin/stat','-c','%d %i %s %.9Y %.9Z','--',@$paths)
        or die "File metadata unavailable\n";
    for my $entry (@$entries) {
        my $line = <$reader>;
        die "Directory changed\n" unless defined($line) &&
            $line =~ /\A(\d+) (\d+) (\d+) (-?\d+)\.(\d{9}) (-?\d+)\.(\d{9})\s*\z/;
        my ($prefix,$mt,$ct) = ("$1:$2:$3:", "$4$5", "$6$7");
        die "File changed\n" unless index($entry->{stamp},$prefix)==0;
        $entry->{stamp} = $prefix.$mt.':'.$ct;
    }
    close($reader) or die "File metadata unavailable\n";
    @$paths=(); @$entries=();
}
sub scan_tree {
    my ($p) = @_;
    my (@dirs, @files);
    my ($links,$special) = (0,0);
    my @pending = (['',$p]);
    my (@paths,@entries);
    my $precise = ft_precise_stat();
    while (my $pair = pop @pending) {
        my ($rel,$dir) = @$pair;
        my @st = lstat $dir;
        die "Unsafe directory\n" unless @st && S_ISDIR($st[2]);
        opendir(my $dh,$dir) or die "Read directory failed\n";
        my @opened = stat $dh;
        die "Directory changed\n" unless @opened && $st[0] == $opened[0] && $st[1] == $opened[1];
        push @dirs, text_path($rel) if length $rel;
        while (defined(my $name = readdir $dh)) {
            next if $name eq '.' || $name eq '..';
            my $leaf = "$dir/$name";
            my $entry = length($rel) ? "$rel/$name" : $name;
            my @s = lstat $leaf;
            die "Directory changed\n" unless @s;
            if (S_ISLNK($s[2])) { ++$links; }
            elsif (S_ISDIR($s[2])) { push @pending, [$entry,$leaf]; }
            elsif (S_ISREG($s[2])) {
                my $meta = file_meta($leaf,0) or die "File disappeared\n";
                die "Unsafe file\n" if $meta->{link} || $meta->{dir} || $meta->{special};
                push @files, {rel=>text_path($entry), mode=>$meta->{mode}, size=>$meta->{size},
                    stamp=>$meta->{stamp},mtime=>int($meta->{mtime}*1000)};
                if ($precise) {
                    push @paths,$leaf;
                    push @entries,$files[-1];
                    precise_batch(\@paths,\@entries) if @paths>=16;
                }
            } else { ++$special; }
        }
        closedir $dh;
    }
    precise_batch(\@paths,\@entries);
    return {dirs=>\@dirs,files=>\@files,skippedSymlinks=>$links,skippedSpecial=>$special};
}
sub stat_path {
    my ($p) = @_;
    my $s = exact_meta($p,0);
    return {exists=>flag(0)} unless $s;
    my $link = $s->{link};
    my $target = $link ? exact_meta($p,1) : $s;
    return {exists=>flag(1), dangling=>flag(1), link=>flag(1), dir=>flag(0), size=>0,mtime=>0,mode=>0}
        unless $target;
    return {%$target, exists=>flag(1), dangling=>flag(0), link=>flag($link),
        dir=>flag($target->{dir}),special=>flag($target->{special}),mtime=>int($target->{mtime}*1000)};
}
sub send_file {
    my ($req, $slice, $started) = @_;
    my $path = byte_path($req->{path});
    my $off = count_bytes($req->{offset} // 0);
    my ($fh,$st) = regular_open($path,O_RDONLY);
    my $len = $slice ? count_bytes($req->{size}) : $st->[7] - $off;
    die "File changed\n" if $len < 0 || $off + $len > $st->[7];
    seek($fh,$off,0) or die "Read offset failed\n";
    $$started = 1;
    respond({ok=>flag(1),size=>$len,mode=>$st->[2]&07777,mtime=>int((Time::HiRes::stat($fh))[9]*1000)})
        unless $slice;
    my $h = !$off && !$slice ? Digest::SHA->new(256) : undef;
    read_body($fh,$len,sub {
        $h->add($_[0]) if $h;
        write_all(\*STDOUT,$_[0]);
    });
    close $fh or die "Read failed\n";
    respond({ok=>flag(1),sha256=>$h->hexdigest}) if $h;
    return undef;
}
sub finalize_part {
    my ($req,$owner,$size,$expected,$actual) = @_;
    my $part = byte_path($req->{partPath});
    my $to = byte_path($req->{path});
    verify_owner($part,$owner,$size);
    if (defined $expected) {
        $actual //= sha_file($part);
        if ($actual ne $expected) {
            verify_owner($part,$owner,$size);
            unlink $part;
            die "SHA-256 mismatch\n";
        }
    }
    my ($fh,$st) = regular_open($part,O_RDONLY,1);
    die "Partial file changed\n" unless "$st->[0]:$st->[1]" eq $owner && $st->[7] == $size;
    if (($req->{mode} // 0)>0) {
        chmod($req->{mode}&0777,$fh) or die "Permission update failed\n";
    }
    if (($req->{mtime} // 0)>0) {
        my $t = $req->{mtime}/1000;
        Time::HiRes::utime($t,$t,$fh) or die "Timestamp update failed\n";
    }
    close $fh or die "Close failed\n";
    verify_owner($part,$owner,$size);
    if ($part ne $to) {
        rename($part,$to) or die "Publish failed\n";
    }
    return {sha256=>$actual};
}
sub receive_file {
    my ($req,$slice) = @_;
    my $part = byte_path($req->{partPath});
    my $len = count_bytes($req->{size});
    my $off = count_bytes($req->{offset} // 0);
    my $verify = !$slice && ($req->{verifySha256} // !$off);
    my $parent = File::Basename::dirname($part);
    File::Path::make_path($parent) unless -d $parent;
    my $flags = O_WRONLY | ($off ? O_APPEND : O_CREAT | O_EXCL);
    my ($fh,$st) = regular_open($part,$flags,1);
    my $owner = "$st->[0]:$st->[1]";
    die "Resumed part size mismatch\n" unless $off == $st->[7];
    die "Partial file changed\n" if defined $req->{owner} && $owner ne $req->{owner};
    my $h = $verify ? Digest::SHA->new(256) : undef;
    read_body(\*STDIN, $len, sub {
        $h->add($_[0]) if $h;
        write_all($fh,$_[0]);
    });
    $fh->sync or die "Disk sync failed\n";
    close $fh or die "Disk write failed\n";
    verify_owner($part,$owner,$off+$len);
    return {owner=>$owner} if $slice;
    my $expected;
    if ($verify) {
        my $trailer = <STDIN>;
        die "Missing SHA-256\n" unless defined $trailer;
        $expected = JSON::PP::decode_json($trailer)->{sha256} // '';
    }
    return finalize_part($req,$owner,$off+$len,$expected,$h ? $h->hexdigest : undef);
}
sub publish {
    my ($req) = @_;
    my $p = byte_path($req->{path});
    my $dest = byte_path($req->{to});
    my $size = count_bytes($req->{size});
    my ($fh,$st) = regular_open($p,O_RDONLY,1);
    my $owner = "$st->[0]:$st->[1]";
    verify_owner($p,$owner,$size);
    my $prior = exact_meta($p,0) or die "Partial file changed\n";
    if (defined $req->{sha256}) {
        my $h = Digest::SHA->new(256);
        read_body($fh,$size,sub{$h->add($_[0])});
        die "SHA-256 mismatch\n" unless $h->hexdigest eq $req->{sha256};
        my $now = exact_meta($p,0) or die "Partial file changed\n";
        die "Partial file changed\n" unless $now->{stamp} eq $prior->{stamp};
    }
    if (($req->{mode} // 0)>0) {
        chmod($req->{mode}&0777,$fh) or die "Permission update failed\n";
    }
    close $fh or die "Close failed\n";
    verify_owner($p,$owner,$size);
    if ($req->{replace}) {
        my $old = exact_meta($dest,0) or die "Destination changed\n";
        die "Destination changed\n" if $old->{link} || $old->{dir} || $old->{special} ||
            (defined $req->{targetStamp} && $req->{targetStamp} ne $old->{stamp});
        rename($p,$dest) or die "Publish failed\n";
    } else {
        link($p,$dest) or die "Publish conflict\n";
        # If this acknowledgement cannot be sent, force explicit reconciliation.
        unlink($p) or exit 1;
    }
    return {};
}
sub control_op {
    my ($req) = @_;
    my $op = $req->{op};
    if ($op eq 'PROBE') {
        my $info = check_endpoint($req);
        return $info;
    }
    if ($op eq 'HOME' || $op eq 'LIST') {
        my $home = $ENV{HOME} || (getpwuid($>))[7];
        return {path=>text_path($home)} if $op eq 'HOME';
        my $p = length($req->{path} // '') ? byte_path($req->{path}) : $home;
        return directory_entries($p,$req->{hidden});
    }
    if ($op eq 'STAT') { return stat_path(byte_path($req->{path})); }
    if ($op eq 'WALK') { return scan_tree(byte_path($req->{path})); }
    if ($op eq 'HASH') { return {sha256=>sha_file(byte_path($req->{path}))}; }
    if ($op eq 'PUBLISH') { return publish($req); }
    if ($op eq 'MKDIR') {
        my $p = byte_path($req->{path});
        File::Path::make_path($p) unless -d $p;
        die "Unsafe directory\n" if -l $p || !-d $p;
        return {path=>$req->{path}};
    }
    if ($op eq 'RENAME') {
        rename(byte_path($req->{from}),byte_path($req->{to})) or die "Rename failed\n";
        return {path=>$req->{to}};
    }
    if ($op eq 'DELETE') {
        my $deleted = 0;
        for my $item (@{$req->{paths}}) {
            my $p = byte_path($item);
            die "Invalid path\n" if $p =~ m{\A(?:/+\.?)+\z};
            if (-l $p || -f $p) { unlink($p) or die "Delete failed\n"; }
            elsif (-d $p) { File::Path::remove_tree($p,{safe=>1}); die "Delete failed\n" if -e $p; }
            else { next; }
            ++$deleted;
        }
        return {deleted=>$deleted};
    }
    die "Unsupported request\n";
}
while (defined(my $line = <STDIN>)) {
    next if $line =~ /\A\s*\z/;
    my ($op,$started) = ('',0);
    my $ok = eval {
        my $req = JSON::PP::decode_json($line);
        $op = $req->{op} // '';
        my $reply;
        if ($op eq 'GET' || $op eq 'SLICE_GET') { $reply = send_file($req, $op eq 'SLICE_GET', \$started); }
        elsif ($op eq 'PUT' || $op eq 'SLICE_PUT') { $reply = receive_file($req, $op eq 'SLICE_PUT'); }
        elsif ($op eq 'SLICE_DONE') {
            $reply = finalize_part($req,$req->{owner},count_bytes($req->{size}),$req->{sha256});
        } else { $reply = control_op($req); }
        respond({ok=>flag(1),%$reply}) if defined $reply;
        1;
    };
    if (!$ok) {
        my $message = $@;
        exit 1 if $started || $op eq 'SLICE_GET';
        $message =~ s/\n\z//;
        if ($message =~ /identity/i) { $message = '서버 또는 계정 신원 변경'; }
        elsif ($message =~ /link|special/i) { $message = '링크 또는 특수 파일 거절'; }
        elsif ($message !~ /\A[A-Za-z0-9 ._-]{1,64}\z/) { $message = '원격 파일 처리 실패'; }
        respond({ok=>flag(0),error=>$message});
        # A partial PUT may have binary bytes still queued in stdin.
        exit 1 if $op eq 'PUT' || $op eq 'SLICE_PUT';
    }
}
