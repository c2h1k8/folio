//! SFTP: folders on a server reached over SSH, shown as `sftp://user@host:port/path`.
//!
//! Neither macOS nor Windows can mount SFTP, so Folio speaks it itself. One connection per
//! server is kept open and shared by the tabs. Logging in tries, in order: a password given for
//! this session, the SSH agent, then the usual key files (~/.ssh/id_ed25519, id_ecdsa, id_rsa)
//! without a passphrase. When none works the page is told ("SFTP_AUTH|…") and asks for a
//! password, which is kept in memory only (to reconnect) and never written anywhere.
//!
//! Server keys are checked against ~/.ssh/known_hosts like `ssh` does with
//! StrictHostKeyChecking=accept-new: a new server is remembered, a changed key is refused.

use russh::client;
use russh::keys::{PrivateKeyWithHashAlg, PublicKey, load_secret_key};
use russh::keys::PublicKeyOrCertificate;
use russh_sftp::client::SftpSession;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

use crate::fs_ops::{dir_preview, file_preview, remote_entry, remote_listing, Listing, Preview, PREVIEW_LIMIT};

/// What the page looks for to ask for a password.
const AUTH_NEEDED: &str = "SFTP_AUTH|";

/// Open connections (by "user@host:port") and passwords typed this session.
#[derive(Default, Clone)]
pub struct Sftp {
    conns: Arc<Mutex<HashMap<String, Arc<Conn>>>>,
    passwords: Arc<Mutex<HashMap<String, String>>>,
}

struct Conn {
    handle: client::Handle<Client>,
    sftp: SftpSession,
}

/* ---------- addresses ---------- */

#[derive(Debug, Clone, PartialEq)]
struct Target {
    user: String,
    host: String,
    port: u16,
    /// The remote path ("/home/me/x"); empty for the login folder.
    path: String,
}

impl Target {
    fn key(&self) -> String {
        format!("{}@{}:{}", self.user, self.host, self.port)
    }
    /// The address of `path` on the same server.
    fn url(&self, path: &str) -> String {
        let port = if self.port == 22 { String::new() } else { format!(":{}", self.port) };
        format!("sftp://{}@{}{}{}", self.user, self.host, port, path)
    }
}

fn local_user() -> String {
    std::env::var("USER").or_else(|_| std::env::var("USERNAME")).unwrap_or_else(|_| "root".into())
}

/// "sftp://user@host:2222/path" → its parts. The user defaults to the local one, the port to 22.
fn parse(url: &str) -> Result<Target, String> {
    let rest = url
        .strip_prefix("sftp://")
        .or_else(|| url.strip_prefix("SFTP://"))
        .ok_or_else(|| format!("SFTP のアドレスではありません: {url}"))?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    let (user, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (u.to_string(), h),
        None => (local_user(), authority),
    };
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) if !h.contains(']') || h.ends_with(']') => (h.trim_matches(['[', ']']).to_string(), p.parse().map_err(|_| format!("ポート番号が読めません: {p}"))?),
        _ => (hostport.trim_matches(['[', ']']).to_string(), 22),
    };
    if host.is_empty() {
        return Err("サーバの名前がありません（例: sftp://user@server/home/user）".into());
    }
    let path = if path == "/" || path.is_empty() { path.to_string() } else { path.trim_end_matches('/').to_string() };
    Ok(Target { user, host, port, path })
}

fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}/{name}") }
}

fn parent_of(path: &str) -> Option<String> {
    if path == "/" || path.is_empty() {
        return None;
    }
    let i = path.rfind('/')?;
    Some(if i == 0 { "/".into() } else { path[..i].to_string() })
}

fn name_of(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

/* ---------- connecting ---------- */

struct Client {
    host: String,
    port: u16,
    changed: Arc<AtomicBool>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else { return Ok(false) };
        let Some(known) = ssh_dir().map(|d| d.join("known_hosts")) else { return Ok(false) };
        match russh::keys::check_known_hosts_path(&self.host, self.port, key, &known) {
            Ok(true) => Ok(true),
            // A server never seen: remember it (as ssh does with accept-new).
            Ok(false) => {
                let _ = russh::keys::known_hosts::learn_known_hosts_path(&self.host, self.port, key, &known);
                Ok(true)
            }
            // Its key is not the one recorded: possibly someone in between. Refuse.
            Err(_) => {
                self.changed.store(true, Ordering::SeqCst);
                Ok(false)
            }
        }
    }
}

impl Sftp {
    /// The open connection to the server, connecting (and logging in) when there is none.
    async fn conn(&self, t: &Target) -> Result<Arc<Conn>, String> {
        let key = t.key();
        let mut conns = self.conns.lock().await;
        if let Some(c) = conns.get(&key) {
            if !c.handle.is_closed() {
                return Ok(c.clone());
            }
            conns.remove(&key);
        }
        let password = self.passwords.lock().await.get(&key).cloned();
        let c = Arc::new(connect(t, password.as_deref()).await?);
        conns.insert(key, c.clone());
        Ok(c)
    }

    async fn forget(&self, t: &Target) {
        self.conns.lock().await.remove(&t.key());
    }

    /// Runs `f` on the server's connection; a connection that dropped is opened again once.
    async fn with<T, F, Fut>(&self, t: &Target, f: F) -> Result<T, String>
    where
        F: Fn(Arc<Conn>) -> Fut,
        Fut: std::future::Future<Output = Result<T, String>>,
    {
        let c = self.conn(t).await?;
        match f(c.clone()).await {
            Err(_) if c.handle.is_closed() => {
                self.forget(t).await;
                f(self.conn(t).await?).await
            }
            r => r,
        }
    }
}

async fn connect(t: &Target, password: Option<&str>) -> Result<Conn, String> {
    let changed = Arc::new(AtomicBool::new(false));
    let handler = Client { host: t.host.clone(), port: t.port, changed: changed.clone() };
    let config = Arc::new(client::Config {
        inactivity_timeout: Some(Duration::from_secs(900)),
        keepalive_interval: Some(Duration::from_secs(30)),
        ..Default::default()
    });
    let connecting = client::connect(config, (t.host.as_str(), t.port), handler);
    let mut handle = match tokio::time::timeout(Duration::from_secs(15), connecting).await {
        Err(_) => return Err(format!("{} に接続できません（応答がありません）", t.host)),
        Ok(Err(e)) if changed.load(Ordering::SeqCst) => {
            let _ = e;
            return Err(format!(
                "{} のホスト鍵が、以前接続したときと違います。サーバを入れ替えたのでなければ、通信が乗っ取られている可能性があります。~/.ssh/known_hosts を確認してください",
                t.host
            ));
        }
        Ok(Err(e)) => return Err(format!("{} に接続できません: {e}", t.host)),
        Ok(Ok(h)) => h,
    };
    if !login(&mut handle, &t.user, password).await {
        return Err(format!("{AUTH_NEEDED}{}", t.key()));
    }
    let channel = handle.channel_open_session().await.map_err(|e| e.to_string())?;
    channel.request_subsystem(true, "sftp").await.map_err(|e| e.to_string())?;
    let sftp = SftpSession::new(channel.into_stream()).await.map_err(|e| format!("SFTP を開始できません: {e}"))?;
    Ok(Conn { handle, sftp })
}

/// Password (if given), then the SSH agent, then key files without a passphrase.
async fn login(h: &mut client::Handle<Client>, user: &str, password: Option<&str>) -> bool {
    if let Some(pw) = password {
        if h.authenticate_password(user, pw).await.map(|r| r.success()).unwrap_or(false) {
            return true;
        }
    }
    let rsa_hash = h.best_supported_rsa_hash().await.ok().flatten().flatten();
    if let Some(mut agent) = agent().await {
        if let Ok(ids) = agent.request_identities().await {
            for id in ids {
                let russh::keys::agent::AgentIdentity::PublicKey { key, .. } = id else { continue };
                let hash = if is_rsa(&key) { rsa_hash } else { None };
                if h.authenticate_publickey_with(user, key, hash, &mut agent).await.map(|r| r.success()).unwrap_or(false) {
                    return true;
                }
            }
        }
    }
    let Some(dir) = ssh_dir() else { return false };
    for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
        let Ok(k) = load_secret_key(dir.join(name), None) else { continue };
        let hash = if is_rsa(k.public_key()) { rsa_hash } else { None };
        let key = PrivateKeyWithHashAlg::new(Arc::new(k), hash);
        if h.authenticate_publickey(user, key).await.map(|r| r.success()).unwrap_or(false) {
            return true;
        }
    }
    false
}

/// ~/.ssh. A development build can be pointed elsewhere (FOLIO_SSH_DIR, without the agent) to
/// try servers without touching the real known_hosts.
fn ssh_dir() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(d) = std::env::var_os("FOLIO_SSH_DIR") {
        return Some(PathBuf::from(d));
    }
    dirs::home_dir().map(|h| h.join(".ssh"))
}

fn is_rsa(k: &PublicKey) -> bool {
    matches!(k.algorithm(), russh::keys::Algorithm::Rsa { .. })
}

type DynAgent = russh::keys::agent::client::AgentClient<Box<dyn russh::keys::agent::client::AgentStream + Send + Unpin>>;

#[cfg(unix)]
async fn agent() -> Option<DynAgent> {
    #[cfg(debug_assertions)]
    if std::env::var_os("FOLIO_SSH_DIR").is_some() {
        return None;
    }
    russh::keys::agent::client::AgentClient::connect_env().await.ok().map(|a| a.dynamic())
}

#[cfg(windows)]
async fn agent() -> Option<DynAgent> {
    // The OpenSSH agent that comes with Windows, then Pageant.
    if let Ok(a) = russh::keys::agent::client::AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await {
        return Some(a.dynamic());
    }
    russh::keys::agent::client::AgentClient::connect_pageant().await.ok().map(|a| a.dynamic())
}

#[cfg(not(any(unix, windows)))]
async fn agent() -> Option<DynAgent> {
    None
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/* ---------- reading ---------- */

/// The folder at `url` as a listing (list_dir comes here for sftp:// paths).
pub async fn list(state: &Sftp, url: &str) -> Result<Listing, String> {
    let t = parse(url)?;
    let (dir, items) = state
        .with(&t, |c| {
            let path = t.path.clone();
            async move {
                let dir = if path.is_empty() { c.sftp.canonicalize(".").await.map_err(err)? } else { path };
                let mut items = Vec::new();
                for e in c.sftp.read_dir(&dir).await.map_err(err)? {
                    let name = e.file_name().to_string();
                    if name == "." || name == ".." {
                        continue;
                    }
                    let meta = e.metadata();
                    let full = join(&dir, &name);
                    let link = meta.is_symlink();
                    // A link to a folder opens like a folder.
                    let is_dir = meta.is_dir() || (link && c.sftp.metadata(&full).await.map(|m| m.is_dir()).unwrap_or(false));
                    items.push((name, full, is_dir, link, meta.size.unwrap_or(0), meta.mtime.map(|m| m as u64 * 1000).unwrap_or(0)));
                }
                Ok((dir, items))
            }
        })
        .await?;
    let entries = items.into_iter().map(|(n, p, d, l, s, m)| remote_entry(n, t.url(&p), d, l, if d { 0 } else { s }, m)).collect();
    let mut crumbs = vec![(format!("{}@{}", t.user, t.host), t.url("/"))];
    let mut at = String::new();
    for part in dir.split('/').filter(|p| !p.is_empty()) {
        at.push('/');
        at.push_str(part);
        crumbs.push((part.to_string(), t.url(&at)));
    }
    Ok(remote_listing(t.url(&dir), parent_of(&dir).map(|p| t.url(&p)), crumbs, entries))
}

/// The preview of a server item: the first part of a file, or what a folder holds.
pub async fn preview(state: &Sftp, path: String) -> Result<Preview, String> {
    let t = parse(&path)?;
    let c = state.conn(&t).await?;
    let meta = c.sftp.metadata(&t.path).await.map_err(err)?;
    if meta.is_dir() {
        let items = c.sftp.read_dir(&t.path).await.map_err(err)?;
        return Ok(dir_preview(items.map(|e| (e.file_name().to_string(), e.file_type().is_dir()))));
    }
    use tokio::io::AsyncReadExt;
    let f = c.sftp.open(&t.path).await.map_err(err)?;
    let mut buf = Vec::new();
    f.take(PREVIEW_LIMIT as u64).read_to_end(&mut buf).await.map_err(err)?;
    Ok(file_preview(&buf, meta.size.unwrap_or(buf.len() as u64)))
}

/// Logs in with a password typed by the user, then keeps it for this session (memory only).
pub async fn log_in(state: &Sftp, url: String, password: String) -> Result<(), String> {
    let t = parse(&url)?;
    state.forget(&t).await;
    state.passwords.lock().await.insert(t.key(), password);
    match state.conn(&t).await {
        Ok(_) => Ok(()),
        Err(e) => {
            state.passwords.lock().await.remove(&t.key());
            Err(if e.starts_with(AUTH_NEEDED) { "ユーザー名かパスワードが違います".into() } else { e })
        }
    }
}

/* ---------- changing ---------- */

pub async fn rename(state: &Sftp, path: String, new_name: String) -> Result<String, String> {
    if new_name.contains('/') || new_name.is_empty() {
        return Err("名前に / は使えません".into());
    }
    let t = parse(&path)?;
    let to = join(&parent_of(&t.path).unwrap_or_else(|| "/".into()), &new_name);
    let from = t.path.clone();
    let to2 = to.clone();
    state
        .with(&t, move |c| {
            let (from, to) = (from.clone(), to2.clone());
            async move {
                if c.sftp.try_exists(&to).await.unwrap_or(false) {
                    return Err(format!("「{}」はすでにあります", name_of(&to)));
                }
                c.sftp.rename(&from, &to).await.map_err(err)
            }
        })
        .await?;
    Ok(t.url(&to))
}

/// A new folder (`dir`: true) or empty file in `parent`.
pub async fn create(state: &Sftp, parent: String, name: String, dir: bool) -> Result<String, String> {
    let t = parse(&parent)?;
    let path = join(&t.path, &name);
    let p2 = path.clone();
    state
        .with(&t, move |c| {
            let path = p2.clone();
            async move {
                if dir {
                    c.sftp.create_dir(&path).await.map_err(err)
                } else {
                    c.sftp.create(&path).await.map(|_| ()).map_err(err)
                }
            }
        })
        .await?;
    Ok(t.url(&path))
}

/// Deletes for good (a server has no trash), folders with what is in them.
pub async fn remove(state: &Sftp, paths: Vec<String>) -> Result<usize, String> {
    let mut n = 0;
    for p in paths {
        let t = parse(&p)?;
        let c = state.conn(&t).await?;
        remove_tree(&c.sftp, &t.path).await?;
        n += 1;
    }
    Ok(n)
}

async fn remove_tree(sftp: &SftpSession, path: &str) -> Result<(), String> {
    let meta = sftp.symlink_metadata(path).await.map_err(err)?;
    if meta.is_dir() && !meta.is_symlink() {
        for e in sftp.read_dir(path).await.map_err(err)? {
            let name = e.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            Box::pin(remove_tree(sftp, &join(path, &name))).await?;
        }
        sftp.remove_dir(path).await.map_err(err)
    } else {
        sftp.remove_file(path).await.map_err(err)
    }
}

/* ---------- copying ---------- */

/// One end of a copy: a path on this computer or on a server.
#[derive(Clone)]
enum Loc {
    Local(PathBuf),
    Remote(Arc<Conn>, Target),
}

type Reader = Box<dyn tokio::io::AsyncRead + Unpin + Send>;
type Writer = Box<dyn tokio::io::AsyncWrite + Unpin + Send>;

impl Loc {
    async fn of(state: &Sftp, p: &str) -> Result<Loc, String> {
        if p.starts_with("sftp://") || p.starts_with("SFTP://") {
            let t = parse(p)?;
            Ok(Loc::Remote(state.conn(&t).await?, t))
        } else {
            Ok(Loc::Local(PathBuf::from(p)))
        }
    }
    /// The address shown to the page (a local path or an sftp:// URL).
    fn id(&self) -> String {
        match self {
            Loc::Local(p) => p.to_string_lossy().into_owned(),
            Loc::Remote(_, t) => t.url(&t.path),
        }
    }
    fn name(&self) -> String {
        match self {
            Loc::Local(p) => p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            Loc::Remote(_, t) => name_of(&t.path),
        }
    }
    fn child(&self, name: &str) -> Loc {
        match self {
            Loc::Local(p) => Loc::Local(p.join(name)),
            Loc::Remote(c, t) => Loc::Remote(c.clone(), Target { path: join(&t.path, name), ..t.clone() }),
        }
    }
    fn server(&self) -> Option<String> {
        match self {
            Loc::Local(_) => None,
            Loc::Remote(_, t) => Some(t.key()),
        }
    }
    /// (is a folder, size)
    async fn stat(&self) -> Result<(bool, u64), String> {
        match self {
            Loc::Local(p) => tokio::fs::metadata(p).await.map(|m| (m.is_dir(), m.len())).map_err(|e| format!("{}: {e}", p.display())),
            Loc::Remote(c, t) => c.sftp.metadata(&t.path).await.map(|m| (m.is_dir(), m.size.unwrap_or(0))).map_err(|e| format!("{}: {e}", t.path)),
        }
    }
    async fn exists(&self) -> bool {
        match self {
            Loc::Local(p) => tokio::fs::symlink_metadata(p).await.is_ok(),
            Loc::Remote(c, t) => c.sftp.try_exists(&t.path).await.unwrap_or(false),
        }
    }
    async fn children(&self) -> Result<Vec<String>, String> {
        match self {
            Loc::Local(p) => {
                let mut rd = tokio::fs::read_dir(p).await.map_err(err)?;
                let mut out = Vec::new();
                while let Some(e) = rd.next_entry().await.map_err(err)? {
                    out.push(e.file_name().to_string_lossy().into_owned());
                }
                Ok(out)
            }
            Loc::Remote(c, t) => Ok(c.sftp.read_dir(&t.path).await.map_err(err)?.map(|e| e.file_name().to_string()).filter(|n| n != "." && n != "..").collect()),
        }
    }
    async fn mkdir(&self) -> Result<(), String> {
        match self {
            Loc::Local(p) => tokio::fs::create_dir_all(p).await.map_err(err),
            Loc::Remote(c, t) => c.sftp.create_dir(&t.path).await.map_err(err),
        }
    }
    async fn reader(&self) -> Result<Reader, String> {
        match self {
            Loc::Local(p) => Ok(Box::new(tokio::fs::File::open(p).await.map_err(err)?)),
            Loc::Remote(c, t) => Ok(Box::new(c.sftp.open(&t.path).await.map_err(err)?)),
        }
    }
    async fn writer(&self) -> Result<Writer, String> {
        match self {
            Loc::Local(p) => Ok(Box::new(tokio::fs::File::create(p).await.map_err(err)?)),
            Loc::Remote(c, t) => Ok(Box::new(c.sftp.create(&t.path).await.map_err(err)?)),
        }
    }
    /// A file left half-written by a cancelled copy.
    async fn remove_file(&self) {
        match self {
            Loc::Local(p) => drop(tokio::fs::remove_file(p).await),
            Loc::Remote(c, t) => drop(c.sftp.remove_file(&t.path).await),
        }
    }
    /// Where `name` can go in this folder without replacing anything: "a.txt", "a 2.txt", …
    async fn free(&self, name: &str) -> Loc {
        let (stem, ext) = match name.rfind('.') {
            Some(i) if i > 0 => (&name[..i], &name[i..]),
            _ => (name, ""),
        };
        let mut at = self.child(name);
        let mut n = 2;
        while at.exists().await {
            at = self.child(&format!("{stem} {n}{ext}"));
            n += 1;
        }
        at
    }
}

enum Halt {
    Cancelled,
    Fail(String),
}
impl From<String> for Halt {
    fn from(e: String) -> Self {
        Halt::Fail(e)
    }
}

/// Counts and reports a copy (to the job list when there is one), and stops it when cancelled.
struct Meter {
    job: Option<crate::jobs::Outside>,
}

impl Meter {
    async fn go_on(&mut self) -> Result<(), Halt> {
        if let Some(j) = &mut self.job {
            if !j.go_on().await {
                return Err(Halt::Cancelled);
            }
        }
        Ok(())
    }
    fn total(&mut self, bytes: u64, files: u64) {
        if let Some(j) = &mut self.job {
            j.total_bytes += bytes;
            j.total_files += files;
        }
    }
    fn file(&mut self, name: &str) {
        if let Some(j) = &mut self.job {
            j.current = name.to_string();
            j.emit(false);
        }
    }
    fn bytes(&mut self, n: u64) {
        if let Some(j) = &mut self.job {
            j.done_bytes += n;
            j.emit(false);
        }
    }
    fn file_done(&mut self) {
        if let Some(j) = &mut self.job {
            j.done_files += 1;
        }
    }
}

/// (bytes, files) under `at`.
async fn tally(at: &Loc) -> (u64, u64) {
    match at.stat().await {
        Ok((true, _)) => {
            let mut sum = (0, 0);
            for n in at.children().await.unwrap_or_default() {
                let (b, f) = Box::pin(tally(&at.child(&n))).await;
                sum = (sum.0 + b, sum.1 + f);
            }
            sum
        }
        Ok((false, size)) => (size, 1),
        Err(_) => (0, 0),
    }
}

async fn copy_tree(from: &Loc, to: &Loc, m: &mut Meter) -> Result<(), Halt> {
    m.go_on().await?;
    let (is_dir, _) = from.stat().await?;
    if is_dir {
        to.mkdir().await?;
        for n in from.children().await? {
            Box::pin(copy_tree(&from.child(&n), &to.child(&n), m)).await?;
        }
        return Ok(());
    }
    m.file(&from.name());
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut r = from.reader().await?;
    let mut w = to.writer().await?;
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        if let Err(h) = m.go_on().await {
            drop(w);
            to.remove_file().await;
            return Err(h);
        }
        let n = r.read(&mut buf).await.map_err(|e| format!("{}: {e}", from.id()))?;
        if n == 0 {
            break;
        }
        w.write_all(&buf[..n]).await.map_err(|e| format!("{}: {e}", to.id()))?;
        m.bytes(n as u64);
    }
    w.shutdown().await.map_err(|e| format!("{}: {e}", to.id()))?;
    m.file_done();
    Ok(())
}

/// Copies or moves `sources` into the folder `dest`, where at least one side is a server.
/// A taken name gets " 2". Moving deletes server originals; local originals are left for the
/// page to put in the trash (so they can be taken back). Returns (source, new place) per item.
async fn transfer(state: &Sftp, sources: &[String], dest: &str, is_move: bool, m: &mut Meter) -> Result<Vec<(String, String)>, Halt> {
    let dest = Loc::of(state, dest).await?;
    if !dest.stat().await?.0 {
        return Err(Halt::Fail(format!("コピー先がフォルダではありません: {}", dest.id())));
    }
    let mut froms = Vec::new();
    for s in sources {
        froms.push(Loc::of(state, s).await?);
    }
    for f in &froms {
        let (b, n) = tally(f).await;
        m.total(b, n);
    }
    let mut done = Vec::new();
    for from in froms {
        let to = dest.free(&from.name()).await;
        let same_server = from.server().is_some() && from.server() == dest.server();
        if is_move && same_server {
            // Within one server a move is a rename: nothing goes over the network.
            if let (Loc::Remote(c, f), Loc::Remote(_, t)) = (&from, &to) {
                if t.path.starts_with(&format!("{}/", f.path)) {
                    return Err(Halt::Fail(format!("フォルダをそれ自身の中に入れることはできません: {}", from.id())));
                }
                c.sftp.rename(&f.path, &t.path).await.map_err(err)?;
                let (b, n) = tally(&to).await;
                m.bytes(b);
                for _ in 0..n {
                    m.file_done();
                }
            }
        } else {
            if let (Loc::Remote(_, f), Loc::Remote(_, t)) = (&from, &to) {
                if same_server && t.path.starts_with(&format!("{}/", f.path)) {
                    return Err(Halt::Fail(format!("フォルダをそれ自身の中に入れることはできません: {}", from.id())));
                }
            }
            copy_tree(&from, &to, m).await?;
            if is_move {
                if let Loc::Remote(c, f) = &from {
                    remove_tree(&c.sftp, &f.path).await?;
                }
            }
        }
        done.push((from.id(), to.id()));
        if let Some(j) = &mut m.job {
            j.moved = done.clone();
        }
    }
    Ok(done)
}

/// Starts a copy / move with a server on either side as a job (progress, pause, cancel).
pub fn start_job(app: tauri::AppHandle, state: Sftp, jobs: &crate::jobs::Jobs, sources: Vec<String>, dest: String, is_move: bool) -> u64 {
    let job = crate::jobs::Outside::new(app, jobs);
    let id = job.id;
    tauri::async_runtime::spawn(async move {
        let mut m = Meter { job: Some(job) };
        let r = transfer(&state, &sources, &dest, is_move, &mut m).await;
        let job = m.job.take().unwrap();
        match r {
            Ok(_) => job.finish(false, None),
            Err(Halt::Cancelled) => job.finish(true, None),
            Err(Halt::Fail(e)) => job.finish(false, Some(e)),
        }
    });
    id
}

/* ---------- local copies (open, preview, thumbnails) ---------- */

/// A local copy of a server file, kept in the temporary folder while it is unchanged on the
/// server (same size and time). Refused above `max` bytes.
pub async fn fetch(state: &Sftp, path: &str, max: u64) -> Result<PathBuf, String> {
    let t = parse(path)?;
    let c = state.conn(&t).await?;
    let meta = c.sftp.metadata(&t.path).await.map_err(err)?;
    if meta.is_dir() {
        return Err("フォルダです".into());
    }
    let size = meta.size.unwrap_or(0);
    if size > max {
        return Err(format!("TOO_BIG|{size}"));
    }
    use sha2::Digest;
    let key = sha2::Sha256::digest(format!("{}|{}|{}", t.url(&t.path), size, meta.mtime.unwrap_or(0)).as_bytes());
    let dir = std::env::temp_dir().join("folio-sftp").join(key.iter().take(8).map(|b| format!("{b:02x}")).collect::<String>());
    let local = dir.join(name_of(&t.path));
    if tokio::fs::metadata(&local).await.map(|m| m.len() == size).unwrap_or(false) {
        return Ok(local);
    }
    tokio::fs::create_dir_all(&dir).await.map_err(err)?;
    // Written under another name first, so a half-done copy is never taken for the file.
    let part = dir.join(format!(".{}.part", name_of(&t.path)));
    let r = copy_tree(&Loc::Remote(c, t), &Loc::Local(part.clone()), &mut Meter { job: None }).await;
    match r {
        Ok(()) => {
            tokio::fs::rename(&part, &local).await.map_err(err)?;
            Ok(local)
        }
        Err(Halt::Fail(e)) => Err(e),
        Err(Halt::Cancelled) => Err("中止しました".into()),
    }
}

/// Opens a server file with its app: it is downloaded to a temporary folder first.
pub async fn open(state: &Sftp, path: String) -> Result<(), String> {
    let local = fetch(state, &path, u64::MAX).await?;
    tauri_plugin_opener::open_path(local.to_string_lossy().into_owned(), None::<&str>).map_err(err)
}

/// A fingerprint of a folder's contents (names, sizes, times), to notice changes on the server.
pub async fn stamp(state: &Sftp, url: &str) -> Result<String, String> {
    let t = parse(url)?;
    state
        .with(&t, |c| {
            let path = t.path.clone();
            async move {
                let dir = if path.is_empty() { c.sftp.canonicalize(".").await.map_err(err)? } else { path };
                let mut items: Vec<String> = c
                    .sftp
                    .read_dir(&dir)
                    .await
                    .map_err(err)?
                    .map(|e| {
                        let m = e.metadata();
                        format!("{}\u{1}{}\u{1}{}", e.file_name(), m.size.unwrap_or(0), m.mtime.unwrap_or(0))
                    })
                    .collect();
                items.sort();
                use sha2::Digest;
                Ok(sha2::Sha256::digest(items.join("\u{2}").as_bytes()).iter().take(12).map(|b| format!("{b:02x}")).collect())
            }
        })
        .await
}

/* ---------- commands ---------- */

#[tauri::command]
pub async fn sftp_preview(state: tauri::State<'_, Sftp>, path: String) -> Result<Preview, String> {
    preview(&state, path).await
}

#[tauri::command]
pub async fn sftp_login(state: tauri::State<'_, Sftp>, url: String, password: String) -> Result<(), String> {
    log_in(&state, url, password).await
}

#[tauri::command]
pub async fn sftp_rename(state: tauri::State<'_, Sftp>, path: String, new_name: String) -> Result<String, String> {
    rename(&state, path, new_name).await
}

#[tauri::command]
pub async fn sftp_create(state: tauri::State<'_, Sftp>, parent: String, name: String, dir: bool) -> Result<String, String> {
    create(&state, parent, name, dir).await
}

#[tauri::command]
pub async fn sftp_remove(state: tauri::State<'_, Sftp>, paths: Vec<String>) -> Result<usize, String> {
    remove(&state, paths).await
}

/// Copy / move with a server on either side, as a job. Returns the job id.
#[tauri::command]
pub fn sftp_job(app: tauri::AppHandle, state: tauri::State<'_, Sftp>, jobs: tauri::State<'_, crate::jobs::Jobs>, sources: Vec<String>, dest: String, is_move: bool) -> u64 {
    start_job(app, state.inner().clone(), &jobs, sources, dest, is_move)
}

/// A local copy of a server file for the preview / thumbnails (at most `max` bytes).
#[tauri::command]
pub async fn sftp_fetch(state: tauri::State<'_, Sftp>, path: String, max: u64) -> Result<String, String> {
    fetch(&state, &path, max).await.map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn sftp_stamp(state: tauri::State<'_, Sftp>, url: String) -> Result<String, String> {
    stamp(&state, &url).await
}

#[tauri::command]
pub async fn sftp_open(state: tauri::State<'_, Sftp>, path: String) -> Result<(), String> {
    open(&state, path).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_addresses() {
        let t = parse("sftp://me@nas.local:2222/home/me/docs/").unwrap();
        assert_eq!(t, Target { user: "me".into(), host: "nas.local".into(), port: 2222, path: "/home/me/docs".into() });
        assert_eq!(t.url("/x"), "sftp://me@nas.local:2222/x");
        let t = parse("sftp://me@server").unwrap();
        assert_eq!((t.port, t.path.as_str()), (22, ""));
        assert_eq!(t.url("/"), "sftp://me@server/");
        assert!(parse("sftp://").is_err());
        assert!(parse("smb://x").is_err());
    }

    /// Against a real server: FOLIO_SFTP_TEST=sftp://user@127.0.0.1:2222/dir (with HOME pointing
    /// at a folder whose .ssh holds the key, so the real known_hosts is left alone).
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn against_server() {
        let base = std::env::var("FOLIO_SFTP_TEST").expect("FOLIO_SFTP_TEST");
        let st = Sftp::default();
        let l = list(&st, &base).await.unwrap();
        let names: Vec<_> = l.entries.iter().map(|e| e.name.clone()).collect();
        println!("list {} → {names:?}", l.path);
        assert!(names.contains(&"docs".to_string()));
        let docs = list(&st, &format!("{base}/docs")).await.unwrap();
        assert_eq!(docs.entries[0].name, "メモ.txt");
        let pv = preview(&st, format!("{base}/docs/メモ.txt")).await.unwrap();
        assert_eq!(pv.text.as_deref(), Some("こんにちは SFTP\nline2\n"));
        let made = create(&st, format!("{base}/docs"), "新規".into(), true).await.unwrap();
        let renamed = rename(&st, made.clone(), "改名".into()).await.unwrap();
        assert!(renamed.ends_with("/docs/改名"));
        assert!(rename(&st, renamed.clone(), "メモ.txt".into()).await.is_err());
        let tmp = std::env::temp_dir().join(format!("folio-sftp-test-{}", std::process::id()));
        std::fs::create_dir_all(tmp.join("up/sub")).unwrap();
        std::fs::write(tmp.join("up/sub/x.txt"), "hello").unwrap();
        let mut m = Meter { job: None };
        let tx = |srcs: Vec<String>, dest: String, mv: bool| {
            let st = st.clone();
            async move { transfer(&st, &srcs, &dest, mv, &mut Meter { job: None }).await.map(|v| v.into_iter().map(|(_, to)| to).collect::<Vec<_>>()).map_err(|e| match e { Halt::Fail(e) => e, Halt::Cancelled => "cancelled".into() }) }
        };
        let _ = &mut m;
        let local_up = tmp.join("up").to_string_lossy().into_owned();
        let up = tx(vec![local_up.clone()], renamed.clone(), false).await.unwrap();
        let up2 = tx(vec![local_up.clone()], renamed.clone(), false).await.unwrap();
        assert!(up2[0].ends_with("/up 2"), "{up2:?}");
        std::fs::create_dir_all(tmp.join("down")).unwrap();
        let down = tx(up.clone(), tmp.join("down").to_string_lossy().into(), false).await.unwrap();
        assert_eq!(std::fs::read_to_string(std::path::Path::new(&down[0]).join("sub/x.txt")).unwrap(), "hello");
        // Copy within the server (streamed through Folio).
        let copied = tx(vec![format!("{base}/docs/メモ.txt")], renamed.clone(), false).await.unwrap();
        assert!(copied[0].ends_with("/改名/メモ.txt"));
        assert_eq!(preview(&st, copied[0].clone()).await.unwrap().text.as_deref(), Some("こんにちは SFTP\nline2\n"));
        // Into itself: refused.
        assert!(tx(vec![renamed.clone()], up[0].clone(), true).await.is_err());
        let s1 = stamp(&st, &format!("{base}/docs")).await.unwrap();
        let moved = tx(up2.clone(), format!("{base}/docs"), true).await.unwrap();
        assert!(moved[0].ends_with("/docs/up 2"));
        assert_ne!(s1, stamp(&st, &format!("{base}/docs")).await.unwrap());
        // Server → this computer, moved: the server copy goes away.
        let back = tx(moved.clone(), tmp.join("down").to_string_lossy().into(), true).await.unwrap();
        assert!(std::path::Path::new(&back[0]).join("sub/x.txt").exists());
        let f = fetch(&st, &format!("{base}/docs/メモ.txt"), 1 << 20).await.unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "こんにちは SFTP\nline2\n");
        assert!(fetch(&st, &format!("{base}/docs/メモ.txt"), 3).await.unwrap_err().starts_with("TOO_BIG|"));
        assert_eq!(remove(&st, vec![renamed]).await.unwrap(), 1);
        let after: Vec<_> = list(&st, &format!("{base}/docs")).await.unwrap().entries.into_iter().map(|e| e.name).collect();
        assert_eq!(after, vec!["メモ.txt".to_string()]);
        let _ = std::fs::remove_dir_all(tmp);
    }

    /// Run with no usable key in HOME: a password is asked for, a wrong one refused.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn password_login() {
        let base = std::env::var("FOLIO_SFTP_TEST").expect("FOLIO_SFTP_TEST");
        let st = Sftp::default();
        let e = list(&st, &base).await.err().unwrap();
        assert!(e.starts_with(AUTH_NEEDED), "{e}");
        assert_eq!(log_in(&st, base.clone(), "wrong".into()).await.unwrap_err(), "ユーザー名かパスワードが違います");
        log_in(&st, base.clone(), "s3cret".into()).await.unwrap();
        assert!(!list(&st, &base).await.unwrap().entries.is_empty());
    }

    /// Run with a different key recorded for the server: the connection is refused.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn changed_host_key() {
        let base = std::env::var("FOLIO_SFTP_TEST").expect("FOLIO_SFTP_TEST");
        let e = list(&Sftp::default(), &base).await.err().unwrap();
        assert!(e.contains("ホスト鍵"), "{e}");
    }

    #[test]
    fn paths() {
        assert_eq!(parent_of("/a/b"), Some("/a".into()));
        assert_eq!(parent_of("/a"), Some("/".into()));
        assert_eq!(parent_of("/"), None);
        assert_eq!(join("/", "a"), "/a");
        assert_eq!(join("/a", "b"), "/a/b");
        assert_eq!(name_of("/a/b.txt"), "b.txt");
    }
}
