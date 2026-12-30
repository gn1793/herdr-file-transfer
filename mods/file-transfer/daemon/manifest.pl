# Endpoint-local rsync metadata worker. Each process serves requests serially.
# Keep directories pinned by descriptor. Resolve one component at a time from
# fchdir rather than traversing a user-controlled tree with absolute paths.
use strict;
use warnings;
use utf8;
use feature 'fc';
use Fcntl qw(O_RDONLY O_WRONLY O_CREAT O_EXCL O_NOFOLLOW O_NONBLOCK);
use Errno qw(ENOENT EINTR);
use Unicode::Normalize ();
use Encode ();
use JSON::PP ();
use Digest::SHA ();
use Time::HiRes ();
use Cwd ();
use IO::Handle ();
use POSIX ();

sub _mf_bytes {
    my ($s)=@_;
    utf8::encode($s) if utf8::is_utf8($s);
    return $s;
}
sub _mf_rel {
    my ($s,$single)=@_;
    die "Invalid literal selection\n" if !defined($s) || ref($s) || !length($s) ||
        $s =~ /\0/ || ($single && index($s,'/')>=0);
    for my $part (split m{/}, $s, -1) {
        die "Unsafe or reserved path\n" if !length($part) || $part eq '.' || $part eq '..' ||
            fc($part) eq '.rsync-partial' || $part =~ /\A\.herdr-rsync-[a-f0-9]{32}(?:\.owner)?\z/i;
    }
    return $s;
}
sub _mf_open_dir {
    my ($leaf)=@_;
    sysopen(my $d,$leaf,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|Fcntl::O_DIRECTORY())
        or die "Cannot open directory\n";
    return $d;
}
sub _mf_cd {
    chdir($_[0]) or die "Directory unavailable\n";
}
sub _mf_dir {
    my ($root,$path,$create,$inspect,$published)=@_;
    my $d=$root;
    _mf_cd($d);
    for my $part (split m{/},$path) {
        my $name=_mf_bytes($part);
        if (!lstat($name)) {
            die "Cannot inspect directory\n" unless $! == ENOENT;
            if ($inspect) {
                die "Destination not writable\n" unless -w '.' && -x '.';
                return undef;
            }
            die "Missing directory\n" unless $create;
            mkdir($name,0755) or die "Cannot create directory\n";
            $$published=1 if $published;
        }
        $d=_mf_open_dir($name);
        _mf_cd($d);
    }
    die "Destination not writable\n" if $inspect && !(-w '.' && -x '.');
    return $d;
}
sub _mf_parent {
    my ($root,$rel,$create,$inspect,$published)=@_;
    my ($dir,$leaf)=_mf_rel($rel) =~ m{\A(?:(.+)/)?([^/]+)\z}s;
    return (_mf_dir($root,$dir//'',$create,$inspect,$published),_mf_bytes($leaf));
}
sub _mf_entry {
    my ($s)=@_;
    die "Unsupported or linked path\n" unless $s && !$s->{link} && !$s->{special};
    return {map { $_=>$s->{$_} } qw(dir stamp size mtime)};
}
sub _mf_names {
    opendir(my $dh,'.') or die "Directory read failed\n";
    my @raw=grep { $_ ne '.' && $_ ne '..' } readdir($dh);
    closedir($dh) or die "Directory close failed\n";
    return sort @raw;
}
sub _mf_visit {
    my ($out,$parent,$name,$rel,$top)=@_;
    _mf_cd($parent);
    my $s=$top ? exact_meta('./'.$name,0) : file_meta($name,0);
    die "Missing source\n" unless $s;
    if ($s->{link}) { $out->{skippedSymlinks}++; return; }
    if ($s->{special}) { $out->{skippedSpecial}++; return; }
    die "Source not readable\n" unless -r $name;
    push @{$out->{entries}}, {rel=>$rel,%{_mf_entry($s)}};
    return unless $s->{dir};
    my $sub=_mf_open_dir($name);
    my $now=file_meta($sub,1);
    die "Source directory changed\n" if !$now || $now->{dev} ne $s->{dev} || $now->{ino} ne $s->{ino};
    _mf_cd($sub);
    for my $raw (_mf_names()) {
        my $child=Encode::decode('UTF-8',$raw,Encode::FB_CROAK()|Encode::LEAVE_SRC());
        _mf_visit($out,$sub,$raw,$rel.'/'._mf_rel($child,1),0);
    }
}
sub _mf_existing {
    my ($root,$rel)=@_;
    my ($d,$leaf)=_mf_parent($root,$rel,0,1);
    return undef unless $d;
    my $s=file_meta($leaf,0);
    return undef if !$s && $! == ENOENT;
    return _mf_entry($s);
}
sub _mf_open_read {
    my ($name)=@_;
    die "Unsupported file type\n" unless -f $name && !-l $name;
    sysopen(my $f,$name,O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or die "Cannot read file\n";
    die "Unsupported file type\n" unless -f $f;
    return $f;
}
sub _mf_read {
    my ($file)=@_;
    while (1) {
        my $n=sysread($file,my $bytes,1048576);
        next if !defined($n) && $! == EINTR;
        die "File read failed\n" unless defined($n);
        return $n ? $bytes : undef;
    }
}
sub _mf_native_sha {
    my ($f)=@_;
    my $pid=open(my $pipe,'-|');
    die "Cannot start native SHA-256\n" unless defined $pid;
    if (!$pid) {
        # Inherit only the pinned file as stdin. No shell, user paths or
        # control channel input are passed to the digest program.
        POSIX::dup2(fileno($f),0)==0 or POSIX::_exit(126);
        exec {'/usr/bin/openssl'} '/usr/bin/openssl','dgst','-sha256','-binary' or POSIX::_exit(127);
    }
    my $raw='';
    while (length($raw)<33) {
        my $n=sysread($pipe,$raw,33-length($raw),length($raw));
        next if !defined($n) && $! == EINTR;
        die "Native SHA-256 read failed\n" unless defined $n;
        last unless $n;
    }
    close($pipe) && length($raw)==32 or die "Native SHA-256 failed\n";
    return unpack('H*',$raw);
}
sub _mf_digest {
    my ($root,$rel,$expected,$staged,$mtime)=@_;
    my ($d,$name)=_mf_parent($root,$rel);
    my $f=_mf_open_read($name);
    my $s=file_meta($f,1);
    die "Unsafe staging entry\n" if $staged && $s->{nlink}!=1;
    if (defined $expected) {
        my $path=index($rel,'/')<0 ? exact_meta('./'.$name,0) : $s;
        die "Source changed\n" unless $path && $path->{stamp} eq $expected &&
            $path->{dev} eq $s->{dev} && $path->{ino} eq $s->{ino};
    }
    # Set timestamps before hashing. From this point through publication no
    # intentional metadata change may mask an intervening write to this inode.
    if ($staged && defined($mtime)) {
        my $atime=(Time::HiRes::stat($f))[8];
        my $before=file_meta($name,0);
        die "Staging file changed\n" unless $before && $s->{stamp} eq $before->{stamp} && $before->{nlink}==1;
        Time::HiRes::utime($atime,$mtime,$f)==1 or die "Cannot set file time\n";
        $s=file_meta($f,1);
        die "Staging file changed\n" unless $s && $s->{nlink}==1;
    }
    my $sum;
    if ($^O eq 'darwin' && $s->{size}>=8*1048576 && -x '/usr/bin/openssl') {
        $sum=_mf_native_sha($f);
    } else {
        my $hash=Digest::SHA->new(256);
        while (defined(my $buf=_mf_read($f))) { $hash->add($buf); }
        $sum=$hash->hexdigest;
    }
    my $after=file_meta($name,0);
    die "File changed while hashing\n" unless $after && $s->{stamp} eq $after->{stamp}
        && $s->{stamp} eq file_meta($f,1)->{stamp};
    return ($sum,$s->{stamp});
}
sub _mf_write {
    my ($f,$buf)=@_;
    my $off=0;
    while ($off<length($buf)) {
        my $n=syswrite($f,$buf,length($buf)-$off,$off);
        next if !defined($n) && $! == EINTR;
        die "Write failed\n" unless $n;
        $off+=$n;
    }
}
sub _mf_basis {
    my ($root,$stage,$file)=@_;
    my ($parent,$name)=_mf_parent($root,$file->{to});
    my $in=_mf_open_read($name);
    die "Destination changed\n" if file_meta($in,1)->{stamp} ne $file->{stamp};
    my ($d,$target)=_mf_parent($stage,$file->{rel},1);
    return if lstat($target); # Preserve this job's partial data on resume.
    die "Cannot inspect stage\n" unless $! == ENOENT;
    sysopen(my $out,$target,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600) or die "Cannot create delta basis\n";
    my $fd=fileno($in);
    unless ($^O eq 'linux' && ioctl($out,0x40049409,$fd)) { # FICLONE
        while (defined(my $buf=_mf_read($in))) { _mf_write($out,$buf); }
    }
    close($out) or die "Cannot close delta basis\n";
    die "Destination changed\n" if file_meta($in,1)->{stamp} ne $file->{stamp};
}
sub _mf_tree {
    my ($d,$remove,$marker)=@_;
    _mf_cd($d);
    my $dev=(stat($d))[0];
    for my $leaf (_mf_names()) {
        next if defined($marker) && $leaf eq $marker;
        my $s=file_meta($leaf,0);
        die "Staging entry missing\n" unless $s;
        if ($s->{dir}) {
            die "Mounted staging directory\n" if $s->{dev} ne $dev;
            my $child=_mf_open_dir($leaf);
            my $now=file_meta($child,1);
            die "Staging directory changed\n" unless $now && $now->{dev} eq $dev && $now->{ino} eq $s->{ino};
            _mf_tree($child,$remove);
            _mf_cd($d);
            rmdir($leaf) or die "Cannot remove directory\n" if $remove;
        } elsif ($remove) {
            unlink($leaf) or die "Cannot remove staging entry\n";
        } elsif ($s->{link} || $s->{special} || $s->{nlink}!=1) {
            die "Unsafe staging entry\n";
        }
    }
}
sub _mf_target {
    my ($root,$f)=@_;
    my $old=_mf_existing($root,$f->{to});
    die "File and directory conflict\n" if $old && !!$old->{dir} != !!$f->{dir};
    if ($f->{dir}) {
        if (defined $f->{stamp}) {
            my ($prefix)=$f->{stamp} =~ /\A(\d+:\d+:)/;
            die "Destination directory changed\n" unless $prefix && $old && index($old->{stamp},$prefix)==0;
        }
    } elsif ($old ? (!defined($f->{stamp}) || $old->{stamp} ne $f->{stamp}) : defined($f->{stamp})) {
        die "Destination changed\n";
    }
}
sub _mf_unique {
    my ($stage,$marker,$files)=@_;
    _mf_cd($stage);
    my $fold=!!lstat(uc($marker));
    for my $key (qw(rel to)) {
        my %seen;
        for my $f (@$files) {
            my $name=_mf_rel($f->{$key});
            $name=Unicode::Normalize::NFD($name) if $fold || $^O eq 'darwin';
            $name=fc($name) if $fold;
            die "Ambiguous destination filenames\n" if $seen{$name}++;
        }
    }
}
sub _mf_commit {
    my ($root,$stage,$files,$published)=@_;
    my %verified;
    # Verify the full batch before any publication. A later conflict or error
    # stops the remaining renames; individual files are always published whole.
    for my $f (@$files) {
        _mf_target($root,$f);
        next if $f->{dir};
        my ($sum,$stamp)=_mf_digest($stage,$f->{rel},undef,1,$f->{mtime});
        die "SHA-256 mismatch\n" unless defined($f->{sha256}) && $sum eq $f->{sha256};
        $verified{$f->{rel}}=$stamp;
    }
    for my $f (@$files) {
        if ($f->{dir}) {
            _mf_target($root,$f);
            _mf_dir($root,$f->{to},1,0,$published);
            next;
        }
        my ($from,$name)=_mf_parent($stage,$f->{rel});
        my $in=_mf_open_read($name);
        my $s=file_meta($in,1);
        die "Verified file changed\n" unless $s && $s->{stamp} eq $verified{$f->{rel}} && $s->{nlink}==1;
        $in->sync or die "Cannot sync staged file\n" if $^O eq 'linux';
        # Linux can address the private source directly through its directory
        # descriptor. macOS lacks traversable /dev/fd directories; revalidate
        # its private path against the open descriptor immediately before use.
        my $source_dir=$^O eq 'linux' && -d '/proc/self/fd' ?
            '/proc/self/fd/'.fileno($from) : Cwd::getcwd();
        die "Cannot resolve stage\n" unless defined($source_dir);
        my $source=$source_dir.'/'.$name;
        my ($dest,$target)=_mf_parent($root,$f->{to},1,0,$published);
        _mf_target($root,$f);
        _mf_cd($dest);
        my $current=file_meta($in,1);
        my $st=file_meta($source,0);
        die "Verified file changed\n" unless $current && $st && $current->{nlink}==1 && $st->{nlink}==1
            && $current->{stamp} eq $verified{$f->{rel}} && $st->{stamp} eq $verified{$f->{rel}};
        if (defined($f->{stamp})) {
            rename($source,$target) or die "Cannot replace destination\n";
        } else {
            # Remove our private link along with the rest of the stage. If
            # that cleanup fails, all selected files were still published.
            link($source,$target) or die "Destination conflict\n";
        }
        $$published=1;
    }
}
sub _mf_cleanup {
    my ($root,$stage,$name,$marker)=@_;
    _mf_tree($stage,1,$marker);
    _mf_cd($root);
    my $s=file_meta($name,0);
    my $d=file_meta($stage,1);
    die "Staging directory changed\n" unless $s && $d && $s->{dir} && $s->{dev} eq $d->{dev} && $s->{ino} eq $d->{ino};
    _mf_cd($stage);
    unlink($marker) or die "Cannot remove staging marker\n";
    _mf_cd($root);
    rmdir($name) or die "Cannot remove staging directory\n";
}
sub _mf_stage {
    my ($root,$req)=@_;
    my ($op,$name,$files)=@$req{qw(op stage files)};
    die "Invalid staging name\n" unless defined($name) && $name =~ /\A\.herdr-rsync-[a-f0-9]{32}\z/;
    my $marker=$name.'.owner';
    my $fresh=$op eq 'prepare' && !$req->{resume};
    _mf_cd($root);
    mkdir($name,0700) or die "Cannot create staging area\n" if $fresh;
    my $stage=_mf_open_dir($name);
    my $s=file_meta($stage,1);
    die "Unsafe staging permissions\n" unless $s->{uid}==$> && !($s->{mode} & 0077);
    my $identity=join(':',$name,$s->{dev},$s->{ino});
    _mf_cd($stage);
    if ($fresh) {
        sysopen(my $out,$marker,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600) or die "Cannot create staging marker\n";
        _mf_write($out,$identity);
        close($out) or die "Cannot save staging marker\n";
    } else {
        my $in=_mf_open_read($marker);
        my $raw;
        die "Staging ownership mismatch\n" unless (stat($in))[3]==1 &&
            sysread($in,$raw,256) && $raw eq $identity;
        _mf_tree($stage,0,$marker) unless $op eq 'cleanup';
    }
    if ($op eq 'prepare') {
        my $ok=eval {
            _mf_unique($stage,$marker,$files);
            for my $f (@$files) {
                _mf_target($root,$f);
                _mf_basis($root,$stage,$f) if !$f->{dir} && defined($f->{stamp});
            }
            1;
        };
        if (!$ok) {
            my $err=$@;
            _mf_cleanup($root,$stage,$name,$marker) if $fresh;
            die $err;
        }
        return {};
    }
    if ($op eq 'commit') {
        _mf_unique($stage,$marker,$files);
        my $published=0;
        my $ok=eval { _mf_commit($root,$stage,$files,\$published); 1 };
        die($published ? "Partial publication\n" : $@) unless $ok;
        eval { _mf_cleanup($root,$stage,$name,$marker); 1 } or die "Published cleanup incomplete\n";
        return {};
    }
    _mf_cleanup($root,$stage,$name,$marker);
    return {};
}
sub _mf_handle {
    my ($root,$req)=@_;
    my $op=$req->{op};
    if ($op eq 'scan') {
        my $r={entries=>[],skippedSymlinks=>0,skippedSpecial=>0};
        my %seen;
        for my $name (@{$req->{names}}) {
            _mf_rel($name,1);
            next if $seen{$name}++;
            _mf_visit($r,$root,_mf_bytes($name),$name,1);
        }
        return $r;
    }
    if ($op eq 'inspect') {
        my %existing;
        for my $rel (@{$req->{rels}}) {
            my $s=_mf_existing($root,$rel);
            $existing{$rel}=$s if $s;
        }
        return {existing=>\%existing};
    }
    if ($op eq 'hash') {
        my %hashes;
        for my $rel (@{$req->{rels}}) {
            my $stamps=$req->{stamps};
            die "Missing source stamp\n" if defined($stamps) && !defined($stamps->{$rel});
            ($hashes{$rel})=_mf_digest($root,$rel,defined($stamps)?$stamps->{$rel}:undef,0);
        }
        for my $f (@{$req->{directories}||[]}) {
            my $rel=_mf_rel($f->{rel});
            my $dir=_mf_dir($root,$rel);
            my $s=index($rel,'/')<0 ? exact_meta('.',0) : file_meta($dir,1);
            die "Source directory changed\n" unless $s && $s->{stamp} eq $f->{stamp};
        }
        return {hashes=>\%hashes};
    }
    die "Unknown file operation\n" unless $op =~ /\A(?:prepare|commit|cleanup)\z/;
    return _mf_stage($root,$req);
}
sub handle {
    my ($req)=@_;
    my $base=$req->{base};
    die "Expected absolute directory\n" unless defined($base) && !ref($base) &&
        $base =~ m{\A/} && $base !~ m{(?:^|/)\.\.(?:/|$)|\0};
    $base =~ s{(?:/\.?)+\z}{}; # A trailing slash must not bypass O_NOFOLLOW.
    my $prev=_mf_open_dir('.');
    my $root=_mf_open_dir(_mf_bytes(length($base)?$base:'/'));
    my $value=eval { _mf_handle($root,$req) };
    my $err=$@;
    _mf_cd($prev);
    die $err if $err;
    return $value;
}
1;
