import { createHash, randomBytes, randomUUID } from "node:crypto";
import { State } from "./state.js";
import { RequestError } from "./command-input.js";

export const memberRoles = ["operator", "reviewer", "viewer"] as const;
export type Role = "owner" | typeof memberRoles[number];

export interface Member {
  id: string;
  name: string;
  role: Role;
  agents: string[];
  revoked?: boolean;
}

type Account = Member & { key: string };
const hash = (token: string) => createHash("sha256").update(token).digest("base64url");
const publicMember = ({ key: _key, ...member }: Account): Member => member;

export class CommandAuth {
  constructor(private readonly state: State) {}

  private issue(member: Member) {
    const token = "chh_" + randomBytes(32).toString("base64url");
    const key = hash(token);
    this.state.put("command", "member:" + member.id, { ...member, key }, "members");
    this.state.put("command", "auth:" + key, member.id);
    return { member, token };
  }

  owner(rotate = false) {
    return this.state.write(() => {
      const old = this.state.get<Account>("command", "member:owner");
      if (old && !rotate) throw new Error("Owner already exists. Use --rotate to invalidate the previous token");
      return this.issue({ id: "owner", name: "Workspace owner", role: "owner", agents: [] });
    });
  }

  invite(name: string, role: Exclude<Role, "owner">, agents: string[]) {
    return this.state.write(() => this.issue({ id: randomUUID(), name, role, agents }));
  }

  update(id: string, agents: string[] | undefined) {
    if (id === "owner") throw new RequestError(400, "The bootstrap owner cannot be changed here");
    return this.state.write(() => {
      const account = this.state.get<Account>("command", "member:" + id);
      if (!account || account.revoked) throw new RequestError(404, "Member not found");
      if (agents) account.agents = agents;
      else account.revoked = true;
      this.state.put("command", "member:" + id, account, "members");
      return publicMember(account);
    });
  }

  authenticate(header: string | undefined): Member {
    if (!header || !/^Bearer chh_[A-Za-z0-9_-]{43}$/.test(header)) throw new RequestError(401, "Enter a workspace access token");
    const key = hash(header.slice(7));
    const id = this.state.get<string>("command", "auth:" + key);
    const account = id ? this.state.get<Account>("command", "member:" + id) : undefined;
    if (!account || account.revoked || account.key !== key) throw new RequestError(401, "Invalid or revoked workspace token");
    return publicMember(account);
  }

  active(id: string): Member {
    const account = this.state.get<Account>("command", "member:" + id);
    if (!account || account.revoked) throw new RequestError(403, "The requesting member is no longer active");
    return publicMember(account);
  }

  list(): Member[] { return this.state.list<Account>("command", "members").map(publicMember); }
}

export function requireRole(member: Member, ...allowed: Role[]) {
  if (!allowed.includes(member.role)) throw new RequestError(403, "Your role cannot perform this operation");
}
