import { execFileSync } from "node:child_process";

function git(args: string[], input?: string) {
  return execFileSync("git", args, { encoding: "utf-8", input });
}

const raw = git(["cat-file", "commit", "HEAD"]);

function find(time: number): string {
  const hash = git(
    ["hash-object", "-t", "commit", "-w", "--stdin"],
    raw.replaceAll(/(?<=^(?:author|committer) .*> )\d+/gmu, `${time}`)
  ).trim();

  return /[02468bdf]$/u.test(hash) ? hash : find(time + 2);
}

const now = Math.floor(Date.now() / 1000);

git(["update-ref", "HEAD", find(now + (now % 2))]);
