#!/usr/bin/env python3
"""Copy the data of an original Graviton (~/.graviton) for this server.

    python3 scripts/import-original.py --dir /path/to/workspace \
        [--from ~/.graviton] [--to ~/.graviton-blood]

--dir is the folder the server is started with. The original's folder is
only read. Stop the original first, or its newest messages may be missed.
Refuses to write into a folder that already has chats.
Not copied: subagent swarm history and saved SSH hosts.
"""
import argparse
import glob
import json
import os
import shutil
import sys

os.umask(0o077)


def load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def num(value):
    return max(0, int(value or 0))


def text(value):
    return value if isinstance(value, str) else "" if value is None else dump(value)


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def images(items):
    return [{"id": text(i.get("id")), "name": text(i.get("name")), "mime_type": text(i.get("mimeType")),
             "data_base64": text(i.get("dataBase64"))} for i in items or []]


def quotes(items):
    return [{"id": text(q.get("id")), "source": text(q.get("source")), "file_path": text(q.get("filePath")),
             "line_range": text(q.get("lineRange")), "text": text(q.get("text")), "kind": text(q.get("kind")),
             "mime_type": text(q.get("mimeType"))} for q in items or []]


def steered(items):
    return [{"id": text(s.get("id")), "content": text(s.get("content")), "attachments": s.get("attachments") or [],
             "images": images(s.get("images")), "quotes": quotes(s.get("quotes")),
             "created_at": num(s.get("createdAt")), "status": text(s.get("status")) or "delivered",
             "delivered_at": num(s.get("deliveredAt"))} for s in items or []]


def tool(call):
    params = call.get("parameters")
    status = text(call.get("status")) or "done"
    return {"id": text(call.get("id")), "name": text(call.get("name")), "kind": text(call.get("kind")) or "other",
            # Nothing is running any more.
            "status": "error" if status in ("running", "pending") else status,
            "title": text(call.get("title")), "parameters_json": "" if params is None else dump(params),
            "output": text(call.get("output")), "diff": text(call.get("diff")),
            "file_path": text(call.get("filePath")),
            "started_at": num(call.get("startedAt")), "finished_at": num(call.get("finishedAt"))}


def turn(t):
    status = text(t.get("status")) or "done"
    return {"id": t["id"], "role": t["role"], "content": text(t.get("content")), "thinking": text(t.get("thinking")),
            "tool_calls": [tool(c) for c in t.get("toolCalls") or []],
            "plan_json": dump(t.get("plan") or []),
            "status": "canceled" if status == "streaming" else status, "error": text(t.get("error")),
            "usage_json": dump(t["usage"]) if t.get("usage") else "",
            "attachments": t.get("attachments") or [], "images": images(t.get("images")),
            "quotes": quotes(t.get("quotes")), "steered": steered(t.get("steeredMessages")),
            "compaction_json": dump(t["compaction"]) if t.get("compaction") else "",
            "thoughts": [{"id": text(b.get("id")), "content": text(b.get("content")),
                          "started_at": num(b.get("startedAt")), "finished_at": num(b.get("finishedAt"))}
                         for b in t.get("thinkingBlocks") or []],
            "model": text(t.get("model")), "effort": text(t.get("effort")), "mode": text(t.get("mode")),
            "created_at": num(t.get("createdAt")), "finished_at": num(t.get("finishedAt"))}


def session(number, s, workspace):
    usage = s.get("cumulativeUsage") or {}
    context = s.get("contextUsage") or {}
    backend = s.get("cliConversationBackend")
    conversation = text(s.get("cliConversationId"))
    model = text(s.get("model"))
    provider = ("claude" if backend == "claude" or model.startswith("claude:")
                else "openai" if backend == "openai-compatible" or model.startswith("openai:") else "agy")
    auto = s.get("autoCompaction")
    return {"id": number, "title": text(s.get("title")), "turns": [turn(t) for t in s.get("turns") or []],
            "status": "idle", "model": model, "effort": text(s.get("effort")) or "medium",
            "mode": text(s.get("mode")) or "default", "cwd": text(s.get("cwd")),
            "workspace_id": workspace(s.get("workspaceId")),
            "claude_session_id": conversation if provider == "claude" else "",
            "acp_session": "" if provider == "claude" else conversation,
            "last_provider": provider if conversation else "",
            "pinned": bool(s.get("pinned")), "archived": bool(s.get("archived")), "num_turns": num(s.get("numTurns")),
            "context_used": num(context.get("used")), "context_size": num(context.get("size")),
            "context_updated_at": num(context.get("updatedAt") or s.get("updatedAt")),
            "in_tokens": num(usage.get("inputTokens")), "out_tokens": num(usage.get("outputTokens")),
            "total_tokens": num(usage.get("totalTokens")), "think_tokens": num(usage.get("thinkingTokens")),
            "cache_tokens": num(usage.get("cacheReadTokens")),
            "queued": [{"id": text(q.get("id")), "prompt": text(q.get("prompt")),
                        "attachments": q.get("attachments") or [], "images": images(q.get("images")),
                        "quotes": quotes(q.get("quotes")), "created_at": num(q.get("createdAt"))}
                       for q in s.get("queuedPrompts") or []],
            "available_commands_json": dump(s.get("availableCommands") or []),
            "inject_ui": bool(s.get("injectUiGuidance")), "extra_dirs": s.get("additionalDirectories") or [],
            "auto_compaction": auto if auto in ("inherit", "on", "off") else "",
            "auto_compaction_threshold": num(s.get("autoCompactionThresholdPercent")),
            "compaction_paused": text(s.get("compactionPausedReason")),
            "created_at": num(s.get("createdAt")), "updated_at": num(s.get("updatedAt"))}


def deleted(number, d, workspace):
    usage = d.get("usage") or {}

    def counts(items, key):
        return [{"name": text(i.get(key)), "chats": 1, "turns": num(i.get("turns")), "tokens": num(i.get("tokens"))}
                for i in items or []]
    return {"id": number, "workspace_id": workspace(d.get("workspaceId")), "turns": num(d.get("turns")),
            "tools": num(d.get("toolCalls")), "in_tokens": num(usage.get("inputTokens")),
            "out_tokens": num(usage.get("outputTokens")), "think_tokens": num(usage.get("thinkingTokens")),
            "cache_tokens": num(usage.get("cacheReadTokens")), "total_tokens": num(usage.get("totalTokens")),
            "models": counts(d.get("byModel"), "model"), "days": counts(d.get("byDay"), "date")}


def skipped(folder, names):
    """Sockets and the like, and a helper folder that links back to the original."""
    paths = {n: os.path.join(folder, n) for n in names}
    return [n for n, p in paths.items() if n == ".quota-home"
            or not (os.path.islink(p) or os.path.isdir(p) or os.path.isfile(p))]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", required=True)
    ap.add_argument("--from", dest="src", default="~/.graviton")
    ap.add_argument("--to", dest="dst", default="~/.graviton-blood")
    args = ap.parse_args()
    src, dst = (os.path.realpath(os.path.expanduser(p)) for p in (args.src, args.dst))
    root = os.path.realpath(args.dir)
    if not os.path.isdir(os.path.join(src, "sessions")):
        sys.exit(f"no Graviton data in {src}")
    if src == dst or os.path.exists(os.path.join(dst, "sessions.json")):
        sys.exit(f"{dst} already has chats; choose another folder")
    os.makedirs(dst, exist_ok=True)

    def save(name, value):
        with open(os.path.join(dst, name), "w", encoding="utf-8") as f:
            f.write(value if isinstance(value, str) else dump(value))

    # This server calls the folder it was started with "default".
    saved = load(os.path.join(src, "workspaces.json"), [])
    ids = {w["id"]: "default" for w in saved if os.path.realpath(w["path"]) == root}

    def workspace(ident):
        return ids.get(ident, ident or "default")
    spaces, seen = [], set()
    for w in saved:
        if workspace(w["id"]) not in seen:
            seen.add(workspace(w["id"]))
            spaces.append({"id": workspace(w["id"]), "name": w["name"], "path": w["path"], "added_at": num(w.get("addedAt"))})
    if "default" not in seen:
        spaces.insert(0, {"id": "default", "name": os.path.basename(root) or root, "path": root, "added_at": 0})
    save("workspaces.json", spaces)

    notes = []
    for path in glob.glob(os.path.join(glob.escape(src), "notes", "*.md")):
        with open(path, encoding="utf-8") as f:
            notes.append({"workspace_id": workspace(os.path.basename(path)[:-3]), "content": f.read(),
                          "updated_at": int(os.stat(path).st_mtime * 1000)})
    save("workspace-notes.json", notes)

    runtime = load(os.path.join(src, "runtime.json"), {})
    if runtime.get("openaiProvider"):
        save("openai-provider.json", runtime["openaiProvider"])
    if runtime.get("autoCompaction"):
        save("compaction.json", runtime["autoCompaction"])
    settings = {"telemetry_enabled": (runtime.get("telemetry") or {}).get("enabled") is True}
    if runtime.get("subagentBridge"):
        settings["subagents_config_json"] = dump(runtime["subagentBridge"])
    save("runtime-settings.json", settings)
    if runtime.get("authMethod"):
        save("providers.json", [{"provider": "gemini", "enabled": True, "auth_method": runtime["authMethod"],
                                 "project": text(runtime.get("gcpProject")), "location": text(runtime.get("gcpLocation"))}])
    accounts = load(os.path.join(src, "profiles.json"), {})
    save("account-profiles.json", {
        "active": accounts.get("activeProfileId") or "default",
        "profiles": [{"id": p["id"], "name": text(p.get("name")), "account_tier": text(p.get("accountTier")),
                      "last_signed_in": num(p.get("lastSignedInAt")), "created_at": num(p.get("createdAt"))}
                     for p in accounts.get("profiles") or []]})
    credentials = os.path.join(src, "provider-credentials.json")
    if os.path.exists(credentials):
        with open(credentials, encoding="utf-8") as f:
            save("provider-credentials.json", f.read())
    # Sign-ins and the agent's own conversations, so chats continue.
    for old, new in (("agy-profile", "agy-profile"), ("agy-profiles", "agy-profiles"),
                     ("agy-openai-profile", "agy-profile-custom")):
        if os.path.isdir(os.path.join(src, old)):
            shutil.copytree(os.path.join(src, old), os.path.join(dst, new), symlinks=True, dirs_exist_ok=True, ignore=skipped)

    chats = [load(p, {}) for p in glob.glob(os.path.join(glob.escape(src), "sessions", "*.json"))]
    chats = sorted((c for c in chats if c.get("id")), key=lambda c: c.get("createdAt") or 0)
    gone = load(os.path.join(src, "deleted-session-stats.json"), [])
    save("deleted-stats.json", [deleted(i, d, workspace) for i, d in enumerate(gone, 1)])
    first = len(gone) + 1
    # Last: its presence means the import is complete.
    save("sessions.json", [session(i, c, workspace) for i, c in enumerate(chats, first)])
    print(f"imported {len(chats)} chats, {len(spaces)} projects, {len(notes)} notes into {dst}")


if __name__ == "__main__":
    main()
