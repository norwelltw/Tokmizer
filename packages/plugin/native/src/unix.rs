use crate::common::{
    invalid, launch_candidates, native_environment_supported, post_exit_released,
    processor_descriptor_name, remaining, Capture, Channel, Descriptor, SPAWN_FRESH,
};
use std::env;
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::mem;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

pub type Stream = UnixStream;

static SIGNAL: AtomicI32 = AtomicI32::new(0);

fn private_directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir()
        || metadata.uid() != unsafe { libc::getuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(invalid());
    }
    Ok(())
}

fn descriptor_named(home: &Path, name: &str) -> io::Result<Descriptor> {
    let directory = home.join("run");
    private_directory(&directory)?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(directory.join(name))?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::getuid() }
        || metadata.mode() & 0o077 != 0
        || metadata.len() > 4096
    {
        return Err(invalid());
    }
    let value: Descriptor = serde_json::from_reader(file.take(4097)).map_err(|_| invalid())?;
    if !value.authentic() || value.home != home {
        return Err(invalid());
    }
    private_directory(value.path.parent().ok_or_else(invalid)?)?;
    let socket = fs::symlink_metadata(&value.path)?;
    if !socket.file_type().is_socket()
        || socket.uid() != unsafe { libc::getuid() }
        || socket.mode() & 0o077 != 0
    {
        return Err(invalid());
    }
    Ok(value)
}

pub fn endpoint(home: &Path) -> Option<(Descriptor, Stream)> {
    for name in [processor_descriptor_name(), "processing.json".to_owned()] {
        if let Ok(descriptor) = descriptor_named(home, &name) {
            if let Ok(stream) = connect(&descriptor.path) {
                return Some((descriptor, stream));
            }
        }
    }
    None
}

pub fn home() -> Option<PathBuf> {
    let home = env::var_os("TOKMIZER_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".tokmizer")))?;
    if !home.is_absolute() {
        return None;
    }
    Some(home)
}

pub fn canonical(path: &Path) -> Option<PathBuf> {
    fs::canonicalize(path).ok()
}

pub fn spawn_processor(home: &Path) -> bool {
    if !native_environment_supported() {
        return false;
    }
    let run = home.join("run");
    if fs::symlink_metadata(&run).is_err() {
        use std::os::unix::fs::DirBuilderExt;
        let _ = fs::DirBuilder::new().mode(0o700).create(&run);
    }
    if private_directory(&run).is_err() {
        return false;
    }
    let commands = launch_candidates(
        "TOKMIZER_PROCESSOR_JS",
        "bin/tkr-processor.js",
        &["processor"],
        &["--max-semi-space-size=1"],
        true,
    );
    if commands.is_empty() {
        return false;
    }
    let marker = home
        .join("run")
        .join(format!("processor-{}.spawn", env!("CARGO_PKG_VERSION")));
    if let Some(age) = fs::symlink_metadata(&marker)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.elapsed().ok())
        .filter(|age| *age < Duration::from_secs(10))
    {
        return age < SPAWN_FRESH;
    }
    let touched = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&marker);
    if touched.is_err() {
        return false;
    }
    use std::os::unix::process::CommandExt;
    commands.into_iter().any(|mut command| {
        command
            .env("TOKMIZER_HOME", home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .is_ok()
    })
}

pub fn create_home(home: &Path) {
    use std::os::unix::fs::DirBuilderExt;
    let _ = fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(home);
}

fn connect(path: &Path) -> io::Result<UnixStream> {
    let mut address: libc::sockaddr_un = unsafe { mem::zeroed() };
    let bytes = path.as_os_str().as_bytes();
    if bytes.len() >= address.sun_path.len() || bytes.contains(&0) {
        return Err(invalid());
    }
    address.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (slot, byte) in address.sun_path.iter_mut().zip(bytes) {
        *slot = *byte as libc::c_char;
    }
    let raw = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if raw < 0 {
        return Err(io::Error::last_os_error());
    }
    let fd = unsafe { OwnedFd::from_raw_fd(raw) };
    if unsafe { libc::fcntl(raw, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let stream = UnixStream::from(fd);
    stream.set_nonblocking(true)?;
    let result = unsafe {
        libc::connect(
            raw,
            &address as *const _ as *const libc::sockaddr,
            mem::size_of_val(&address) as libc::socklen_t,
        )
    };
    if result < 0 {
        let error = io::Error::last_os_error();
        if !matches!(
            error.raw_os_error(),
            Some(libc::EINPROGRESS) | Some(libc::EAGAIN)
        ) {
            return Err(error);
        }
        let mut poll = libc::pollfd {
            fd: raw,
            events: libc::POLLOUT,
            revents: 0,
        };
        if unsafe { libc::poll(&mut poll, 1, 250) } <= 0 {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "processing connect timeout",
            ));
        }
        let mut status: libc::c_int = 0;
        let mut size = mem::size_of_val(&status) as libc::socklen_t;
        if unsafe {
            libc::getsockopt(
                raw,
                libc::SOL_SOCKET,
                libc::SO_ERROR,
                &mut status as *mut _ as *mut _,
                &mut size,
            )
        } < 0
        {
            return Err(io::Error::last_os_error());
        }
        if status != 0 {
            return Err(io::Error::from_raw_os_error(status));
        }
    }
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_millis(250)))?;
    stream.set_write_timeout(Some(Duration::from_millis(250)))?;
    Ok(stream)
}

fn write_until(stream: &mut UnixStream, mut bytes: &[u8], deadline: Instant) -> io::Result<()> {
    while !bytes.is_empty() {
        stream.set_write_timeout(Some(remaining(deadline)?))?;
        match stream.write(bytes) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "processing connection closed",
                ))
            }
            Ok(count) => bytes = &bytes[count..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

fn read_until(stream: &mut UnixStream, mut bytes: &mut [u8], deadline: Instant) -> io::Result<()> {
    while !bytes.is_empty() {
        stream.set_read_timeout(Some(remaining(deadline)?))?;
        match stream.read(bytes) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "processing connection closed",
                ))
            }
            Ok(count) => bytes = &mut bytes[count..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

impl Channel for UnixStream {
    fn write_until(&mut self, bytes: &[u8], deadline: Instant) -> io::Result<()> {
        write_until(self, bytes, deadline)
    }

    fn read_until(&mut self, bytes: &mut [u8], deadline: Instant) -> io::Result<()> {
        read_until(self, bytes, deadline)
    }
}

extern "C" fn signal_received(signal: libc::c_int) {
    SIGNAL.store(signal, Ordering::SeqCst);
}

struct Signals(Vec<(libc::c_int, libc::sigaction)>);

impl Signals {
    fn install() -> io::Result<Self> {
        let mut handlers = Self(Vec::new());
        for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP, libc::SIGQUIT] {
            let mut action: libc::sigaction = unsafe { mem::zeroed() };
            let mut previous: libc::sigaction = unsafe { mem::zeroed() };
            action.sa_sigaction = signal_received as *const () as usize;
            unsafe {
                libc::sigemptyset(&mut action.sa_mask);
            }
            if unsafe { libc::sigaction(signal, &action, &mut previous) } < 0 {
                return Err(io::Error::last_os_error());
            }
            handlers.0.push((signal, previous));
            if previous.sa_sigaction == libc::SIG_IGN {
                unsafe {
                    libc::sigaction(signal, &previous, std::ptr::null_mut());
                }
            }
        }
        Ok(handlers)
    }
}

impl Drop for Signals {
    fn drop(&mut self) {
        for (signal, previous) in &self.0 {
            unsafe {
                libc::sigaction(*signal, previous, std::ptr::null_mut());
            }
        }
    }
}

fn keep_draining(pipe: OwnedFd) {
    unsafe {
        let flags = libc::fcntl(pipe.as_raw_fd(), libc::F_GETFL);
        if flags >= 0 {
            libc::fcntl(pipe.as_raw_fd(), libc::F_SETFL, flags & !libc::O_NONBLOCK);
        }
    }
    let _ = Command::new("/bin/cat")
        .stdin(Stdio::from(pipe))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .current_dir("/")
        .process_group(0)
        .spawn();
}

pub fn capture(
    args: &[OsString],
    home: &Path,
    timeout: u64,
    extra_env: &[(String, OsString)],
) -> io::Result<(Capture, Capture, i32)> {
    let _signals = Signals::install()?;
    let mut timed_out = false;
    let mut tree: Vec<u32> = Vec::new();
    let path = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|entry| !entry.as_os_str().is_empty() && entry != &home.join("shims"))
        .collect::<Vec<_>>();
    let mut child = Command::new(&args[0])
        .args(&args[1..])
        .env("PATH", env::join_paths(path).map_err(|_| invalid())?)
        .env(crate::common::CAPTURING_ENV, "1")
        .envs(extra_env.iter().map(|(name, value)| (name, value)))
        .stdin(Stdio::inherit())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let mut polls = [
        libc::pollfd {
            fd: stdout.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: stderr.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
    ];
    for poll in &polls {
        let flags = unsafe { libc::fcntl(poll.fd, libc::F_GETFL) };
        if flags >= 0 {
            unsafe {
                libc::fcntl(poll.fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            }
        }
    }
    let mut captures = [Capture::stdout(), Capture::new()];
    let start = Instant::now();
    let mut terminated = None;
    let mut status = None;
    let mut exited: Option<Instant> = None;
    let mut last_data = start;
    while status.is_none() || polls.iter().any(|poll| poll.fd >= 0) {
        if status.is_none() {
            match child.try_wait() {
                Ok(value) => status = value,
                Err(_) => {
                    let _ = child.kill();
                    status = child.wait().ok();
                }
            }
        }
        if status.is_some() && exited.is_none() {
            exited = Some(Instant::now());
        }
        if exited.is_some_and(|time| post_exit_released(time, last_data, Instant::now())) {
            // A background descendant keeps the pipes open: deliver what was
            // read without waiting for (or killing) it.
            if polls[0].fd >= 0 {
                keep_draining(stdout.into());
            }
            if polls[1].fd >= 0 {
                keep_draining(stderr.into());
            }
            break;
        }
        let signal = SIGNAL.swap(0, Ordering::SeqCst);
        if signal != 0 && status.is_none() {
            unsafe {
                libc::kill(child.id() as libc::pid_t, signal);
            }
        }
        if start.elapsed() >= Duration::from_millis(timeout) && terminated.is_none() {
            if status.is_none() {
                timed_out = true;
                // Children of the command would outlive it: signal the whole tree.
                tree = descendants(child.id());
                unsafe {
                    libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
                }
                signal_all(&tree, libc::SIGTERM);
            }
            terminated = Some(Instant::now());
        }
        if terminated.is_some_and(|time| time.elapsed() >= Duration::from_secs(2)) {
            if status.is_none() {
                let _ = child.kill();
                status = child.wait().ok();
            }
            signal_all(&tree, libc::SIGKILL);
            for (poll, capture) in polls.iter_mut().zip(&mut captures) {
                if poll.fd >= 0 {
                    capture.truncated = true;
                    poll.fd = -1;
                }
            }
            break;
        }
        let streams_closed = polls.iter().all(|poll| poll.fd < 0);
        if streams_closed && status.is_some() {
            break;
        }
        let result =
            unsafe { libc::poll(polls.as_mut_ptr(), 2, if streams_closed { 1 } else { 10 }) };
        if result < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            for (poll, capture) in polls.iter_mut().zip(&mut captures) {
                capture.truncated = true;
                poll.fd = -1;
            }
        }
        for (poll, capture) in polls.iter_mut().zip(&mut captures) {
            if poll.fd < 0 || poll.revents == 0 {
                continue;
            }
            let mut buffer = [0u8; 65536];
            let count = unsafe { libc::read(poll.fd, buffer.as_mut_ptr() as *mut _, buffer.len()) };
            if count > 0 {
                capture.append(&buffer[..count as usize]);
                last_data = Instant::now();
            } else if count == 0 {
                poll.fd = -1;
            } else if !matches!(
                io::Error::last_os_error().kind(),
                io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
            ) {
                capture.truncated = true;
                poll.fd = -1;
            }
        }
    }
    let [stdout, stderr] = captures;
    let code = status
        .map(|status| {
            status
                .code()
                .unwrap_or_else(|| 128 + status.signal().unwrap_or(15))
        })
        .unwrap_or(1);
    if timed_out {
        // Say why the command stopped: a silent exit 143 reads like a crash of the command itself.
        let mut stderr = stderr;
        if !stderr.bytes.is_empty() && !stderr.bytes.ends_with(b"\n") {
            stderr.append(b"\n");
        }
        stderr.append(
            format!(
                "tkr: stopped after {} (TOKMIZER_EXEC_TIMEOUT_MS). Run it in the background for longer jobs.\n",
                if timeout >= 60_000 {
                    format!("{} min", (timeout + 30_000) / 60_000)
                } else {
                    format!("{} s", (timeout + 500) / 1000)
                }
            )
            .as_bytes(),
        );
        return Ok((stdout, stderr, code));
    }
    Ok((stdout, stderr, code))
}

pub fn streams_split() -> bool {
    use std::io::IsTerminal;
    use std::os::fd::AsFd;
    let target = |fd: std::os::fd::BorrowedFd| -> io::Result<(u64, u64, bool)> {
        let meta = fs::File::from(fd.try_clone_to_owned()?).metadata()?;
        let kind = meta.file_type();
        let apart = kind.is_file() || (kind.is_char_device() && !fd.is_terminal());
        Ok((meta.dev(), meta.ino(), apart))
    };
    match (target(io::stdout().as_fd()), target(io::stderr().as_fd())) {
        (Ok(out), Ok(err)) => (out.0, out.1) != (err.0, err.1) && (out.2 || err.2),
        _ => true,
    }
}

pub fn script_fallback(variable: &str, relative: &str, words: &[&str], input: Vec<u8>) -> i32 {
    let _signals = Signals::install().ok();
    let child = launch_candidates(variable, relative, words, &[], false)
        .into_iter()
        .find_map(|mut command| {
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit())
                .spawn()
                .ok()
        });
    let Some(mut child) = child else { return 0 };
    if let Some(mut sink) = child.stdin.take() {
        std::thread::spawn(move || {
            let mut source = io::Cursor::new(input).chain(io::stdin());
            let _ = io::copy(&mut source, &mut sink);
        });
    }
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return status
                    .code()
                    .unwrap_or_else(|| 128 + status.signal().unwrap_or(15))
            }
            Ok(None) => {}
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return 0;
            }
        }
        let signal = SIGNAL.swap(0, Ordering::SeqCst);
        if signal != 0 {
            unsafe {
                libc::kill(child.id() as libc::pid_t, signal);
            }
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragmented_reads_share_one_deadline() {
        let (mut reader, mut writer) = UnixStream::pair().unwrap();
        let sending = std::thread::spawn(move || {
            for _ in 0..20 {
                if writer.write_all(&[1]).is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        let started = Instant::now();
        let result = read_until(
            &mut reader,
            &mut [0; 20],
            started + Duration::from_millis(25),
        );
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_millis(100));
        drop(reader);
        sending.join().unwrap();
    }

    fn run(script: &str) -> (Capture, Capture, i32, Duration) {
        let args = ["sh", "-c", script].map(OsString::from);
        let started = Instant::now();
        let (stdout, stderr, code) =
            capture(&args, Path::new("/nonexistent-tokmizer-home"), 60_000, &[]).unwrap();
        (stdout, stderr, code, started.elapsed())
    }

    #[test]
    fn background_descendant_holding_pipes_does_not_block_capture() {
        let (stdout, stderr, code, elapsed) = run("sleep 15 & echo started; echo oops >&2; exit 3");
        assert!(elapsed < Duration::from_secs(2), "took {elapsed:?}");
        assert_eq!(code, 3);
        assert_eq!(stdout.bytes, b"started\n");
        assert_eq!(stderr.bytes, b"oops\n");
        assert!(!stdout.truncated && !stderr.truncated);
    }

    #[test]
    fn output_written_right_before_exit_is_kept() {
        let (stdout, _, code, _) =
            run("i=0; while [ $i -lt 2000 ]; do echo line$i; i=$((i+1)); done; printf tail");
        assert_eq!(code, 0);
        let text = String::from_utf8(stdout.bytes).unwrap();
        let lines: Vec<&str> = text.split('\n').collect();
        assert_eq!(lines.len(), 2001);
        assert_eq!(lines[1999], "line1999");
        assert_eq!(lines[2000], "tail");
    }

    #[test]
    fn output_a_descendant_writes_shortly_after_exit_is_kept() {
        let (stdout, _, code, _) = run("(sleep 0.05; echo late) & echo early");
        assert_eq!(code, 0);
        assert_eq!(stdout.bytes, b"early\nlate\n");
    }

    #[test]
    fn running_commands_are_still_awaited() {
        let (stdout, _, code, elapsed) = run("sleep 0.5; echo done");
        assert_eq!(code, 0);
        assert_eq!(stdout.bytes, b"done\n");
        assert!(elapsed >= Duration::from_millis(500));
    }
}

/// Every process below `root`, read once from `ps`; empty when `ps` is missing.
pub(crate) fn descendants(root: u32) -> Vec<u32> {
    let Ok(out) = Command::new("ps")
        .args(["-A", "-o", "pid=,ppid="])
        .stderr(Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    let mut children: std::collections::HashMap<u32, Vec<u32>> = std::collections::HashMap::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let mut parts = line
            .split_whitespace()
            .filter_map(|part| part.parse::<u32>().ok());
        if let (Some(pid), Some(ppid)) = (parts.next(), parts.next()) {
            children.entry(ppid).or_default().push(pid);
        }
    }
    let mut found = Vec::new();
    let mut queue: std::collections::VecDeque<u32> =
        children.get(&root).cloned().unwrap_or_default().into();
    while let Some(pid) = queue.pop_front() {
        if found.len() >= 4096 {
            break;
        }
        found.push(pid);
        queue.extend(children.get(&pid).cloned().unwrap_or_default());
    }
    found
}

fn signal_all(pids: &[u32], signal: libc::c_int) {
    for pid in pids {
        unsafe {
            libc::kill(*pid as libc::pid_t, signal);
        }
    }
}
