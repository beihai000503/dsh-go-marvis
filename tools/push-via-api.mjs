#!/usr/bin/env node
// push-via-api.mjs —— 在 github.com:443 连不上的时候，用 Git Data API 把本地提交推上去。
//
// 为什么需要它：国内不挂 VPN 时 `git push`（走 github.com:443）经常握手就超时，
// 但 api.github.com 往往是通的。这个脚本只碰 api.github.com，不碰 github.com。
//
// 用法：
//   node tools/push-via-api.mjs            # 只看：本地领先远端哪些文件（dry-run）
//   node tools/push-via-api.mjs --push     # 真推：blob → tree → commit → 改 ref
//
// 前提：`gh auth token` 能拿到有 repo 权限的 token（本机 gh 已登录就行）。
//
// 一个细节：它按本地 HEAD 的「tree + parent + author/committer + message」原样
// 造提交，所以 GitHub 算出来的 commit sha 和本地那个一模一样 —— 推完本地不用
// fetch、也不会出现「历史分叉」。造不出来（比如已经被别的机器推过）就报错退出，
// 不会瞎改。
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

const API = "https://api.github.com"

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim()
}

/** 跟 git() 一样，但**不**去掉末尾换行 —— 提交对象原样读要用这个 */
function gitRaw(...args) {
  return execFileSync("git", args, { encoding: "utf8" })
}

function token() {
  const t = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim()
  if (t === "") throw new Error("拿不到 gh token：先跑一次 gh auth login")
  return t
}

const TOKEN = token()

async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  const json = text === "" ? null : JSON.parse(text)
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status} ${json?.message ?? text}`)
  }
  return json
}

/** 从 origin 的 URL 里认出 owner/repo */
function remoteRepo() {
  const url = git("remote", "get-url", "origin")
  const m = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/)
  if (m === null) throw new Error(`认不出 origin：${url}`)
  return { owner: m[1], repo: m[2] }
}

/** 本地 HEAD 的原始 commit 对象 */
function headCommit() {
  // 注意：不能 trim。提交对象末尾那个换行是算 sha 的一部分，去掉就对不上了。
  const raw = gitRaw("cat-file", "-p", "HEAD")
  const [header, ...rest] = raw.split("\n\n")
  const lines = header.split("\n")
  // 注意：authorRaw / committerRaw 要带 "author " / "committer " 前缀，
  // 因为拼回提交对象时前缀本身就是对象内容的一部分。
  const authorRaw = lines.find((l) => l.startsWith("author "))
  const committerRaw = lines.find((l) => l.startsWith("committer "))
  const authorLine = authorRaw?.slice("author ".length)
  const committerLine = committerRaw?.slice("committer ".length)
  // "Name <mail> 1734600000 +0800"
  const parse = (line) => {
    const m = line.match(/^(.*) <([^>]*)> (\d+) ([+-]\d{4})$/)
    if (m === null) throw new Error(`看不懂的提交身份：${line}`)
    const iso = new Date(Number(m[3]) * 1000).toISOString().replace("Z", m[4].slice(0, 3) + ":" + m[4].slice(3))
    return { name: m[1], email: m[2], date: iso }
  }
  return {
    sha: git("rev-parse", "HEAD"),
    tree: git("rev-parse", "HEAD^{tree}"),
    parent: lines.find((l) => l.startsWith("parent "))?.slice(7) ?? null,
    author: parse(authorLine),
    committer: parse(committerLine),
    authorRaw,
    committerRaw,
    message: rest.join("\n\n"),
  }
}

/**
 * 把本地提交原样拼出来，问 git 它自己的 sha 是多少。
 *
 * 这是 push 之前的自检：拼得回来，说明 API 那边造出来的提交号也会一样，
 * 本地和远端就不会分叉；拼不回来就说明这个提交对象里有我们不认识的头
 * （gpgsig、encoding 之类），那就别硬推。
 */
function reproduceLocalSha(head) {
  const header = [
    `tree ${head.tree}`,
    ...(head.parent === null ? [] : [`parent ${head.parent}`]),
    head.authorRaw,
    head.committerRaw,
  ].join("\n")
  const text = `${header}\n\n${head.message}`
  return execFileSync("git", ["hash-object", "-t", "commit", "--stdin"], {
    input: text,
    encoding: "utf8",
  }).trim()
}

/** 本地每个文件的 (path, mode, blob sha) —— 直接问 git，不要自己算 */
function localTree() {
  const out = git("ls-tree", "-r", "-z", "HEAD")
  const entries = []
  for (const chunk of out.split("\0")) {
    if (chunk === "") continue
    const m = chunk.match(/^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/)
    if (m === null) continue
    entries.push({ mode: m[1], type: m[2], sha: m[3], path: m[4] })
  }
  return entries
}

async function run() {
const { owner, repo } = remoteRepo()
const head = headCommit()
const branch = git("rev-parse", "--abbrev-ref", "HEAD")

let remoteHeadSha = ""
try {
  const ref = await api("GET", `/repos/${owner}/${repo}/git/ref/heads/${branch}`)
  remoteHeadSha = ref.object.sha
} catch (e) {
  if (!String(e.message).includes("404")) throw e
}
console.log(`仓库 ${owner}/${repo}  分支 ${branch}`)
console.log(`本地 HEAD ${head.sha}`)
console.log(`远端 HEAD ${remoteHeadSha === "" ? "(还不存在)" : remoteHeadSha}`)

// 先自检：本地这个提交能不能原样拼回来
const repro = reproduceLocalSha(head)
if (repro !== head.sha) {
  console.log(`\n✗ 本地提交拼不回来：${repro} ≠ ${head.sha}`)
  console.log("   这个提交对象里可能有 gpgsig / encoding 之类的头，API 复制不了。")
  console.log("   这种情况只能等 github.com 通了用 git push，或者换个没有签名的提交。")
  return 5
}

if (remoteHeadSha === head.sha) {
  console.log("两边一样，没东西可推。")
  return 0
}
if (remoteHeadSha !== "" && head.parent !== remoteHeadSha) {
  console.log("⚠️ 本地不是直接长在远端那个提交上（有人先推过，或者本地落后）。")
  console.log("   这个脚本只做「快进」，这种情况先 git pull 再说，别硬推。")
  return 2
}

// 远端那份树，用来算「哪些文件真的变了」
let remoteFiles = new Map()
if (remoteHeadSha !== "") {
  const root = await api("GET", `/repos/${owner}/${repo}/git/commits/${remoteHeadSha}`)
  const tree = await api("GET", `/repos/${owner}/${repo}/git/trees/${root.tree.sha}?recursive=1`)
  remoteFiles = new Map(tree.tree.filter((t) => t.type === "blob").map((t) => [t.path, t.sha]))
}

const local = localTree()
const changed = local.filter((f) => remoteFiles.get(f.path) !== f.sha)
const removed = [...remoteFiles.keys()].filter((p) => !local.some((f) => f.path === p))

console.log(`\n要上传 ${changed.length} 个文件，删掉 ${removed.length} 个：`)
for (const f of changed) console.log(`  + ${f.path}`)
for (const p of removed) console.log(`  - ${p}`)

if (!process.argv.includes("--push")) {
  console.log("\n（只是看一眼。真要推就加 --push）")
  return 0
}

// blob 已经存在的话 GitHub 会直接复用；缺的才真传
const treeEntries = []
for (const f of changed) {
  const content = readFileSync(f.path)
  const blob = await api("POST", `/repos/${owner}/${repo}/git/blobs`, {
    content: content.toString("base64"),
    encoding: "base64",
  })
  treeEntries.push({ path: f.path, mode: f.mode, type: "blob", sha: blob.sha })
}
for (const p of removed) {
  treeEntries.push({ path: p, mode: "100644", type: "blob", sha: null })
}

async function createTree(baseTree) {
  return api("POST", `/repos/${owner}/${repo}/git/trees`, {
    ...(baseTree === undefined ? {} : { base_tree: baseTree }),
    tree: treeEntries,
  })
}

let newTree
if (remoteHeadSha === "") {
  newTree = await createTree(undefined)
} else {
  const root = await api("GET", `/repos/${owner}/${repo}/git/commits/${remoteHeadSha}`)
  newTree = await createTree(root.tree.sha)
}

if (newTree.sha !== head.tree) {
  console.log(`\n⚠️ 造出来的树和本地不一致：远端 ${newTree.sha} / 本地 ${head.tree}`)
  console.log("   多半是 .gitignore 或者大小写的问题，先别推，回头看看差在哪。")
  return 3
}

const commit = await api("POST", `/repos/${owner}/${repo}/git/commits`, {
  message: head.message,
  tree: newTree.sha,
  parents: remoteHeadSha === "" ? [] : [remoteHeadSha],
  author: head.author,
  committer: head.committer,
})

if (commit.sha !== head.sha) {
  console.log(`\n⚠️ 远端造的提交 sha 和本地不同（${commit.sha} vs ${head.sha}）。`)
  console.log("   内容是一样的，但提交号对不上，说明作者/时间那几项没法原样复现。")
  console.log("   远端已经建好提交了，但 ref 没动；要采用就手动改 ref。")
  return 4
}

if (remoteHeadSha === "") {
  await api("POST", `/repos/${owner}/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha })
} else {
  await api("PATCH", `/repos/${owner}/${repo}/git/refs/heads/${branch}`, { sha: commit.sha, force: false })
}
console.log(`\n推好了：${owner}/${repo}@${branch} → ${commit.sha.slice(0, 7)}`)
return 0
}

const code = await run().catch((e) => {
  console.error(`× ${e.message}`)
  return 1
})
process.exitCode = code
