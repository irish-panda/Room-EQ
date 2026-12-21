import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { Client } from "jsr:@db/postgres@0.19.5";

const SUPABASE_CA = `-----BEGIN CERTIFICATE-----
MIIDxDCCAqygAwIBAgIUbLxMod62P2ktCiAkxnKJwtE9VPYwDQYJKoZIhvcNAQEL
BQAwazELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5l
dyBDYXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJh
c2UgUm9vdCAyMDIxIENBMB4XDTIxMDQyODEwNTY1M1oXDTMxMDQyNjEwNTY1M1ow
azELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5ldyBD
YXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJhc2Ug
Um9vdCAyMDIxIENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQXW
QyHOB+qR2GJobCq/CBmQ40G0oDmCC3mzVnn8sv4XNeWtE5XcEL0uVih7Jo4Dkx1Q
DmGHBH1zDfgs2qXiLb6xpw/CKQPypZW1JssOTMIfQppNQ87K75Ya0p25Y3ePS2t2
GtvHxNjUV6kjOZjEn2yWEcBdpOVCUYBVFBNMB4YBHkNRDa/+S4uywAoaTWnCJLUi
cvTlHmMw6xSQQn1UfRQHk50DMCEJ7Cy1RxrZJrkXXRP3LqQL2ijJ6F4yMfh+Gyb4
O4XajoVj/+R4GwywKYrrS8PrSNtwxr5StlQO8zIQUSMiq26wM8mgELFlS/32Uclt
NaQ1xBRizkzpZct9DwIDAQABo2AwXjALBgNVHQ8EBAMCAQYwHQYDVR0OBBYEFKjX
uXY32CztkhImng4yJNUtaUYsMB8GA1UdIwQYMBaAFKjXuXY32CztkhImng4yJNUt
aUYsMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAB8spzNn+4VU
tVxbdMaX+39Z50sc7uATmus16jmmHjhIHz+l/9GlJ5KqAMOx26mPZgfzG7oneL2b
VW+WgYUkTT3XEPFWnTp2RJwQao8/tYPXWEJDc0WVQHrpmnWOFKU/d3MqBgBm5y+6
jB81TU/RG2rVerPDWP+1MMcNNy0491CTL5XQZ7JfDJJ9CCmXSdtTl4uUQnSuv/Qx
Cea13BX2ZgJc7Au30vihLhub52De4P/4gonKsNHYdbWjg7OWKwNv/zitGDVDB9Y2
CMTyZKG3XEu5Ghl1LEnI3QmEKsqaCLv12BnVjbkSeZsMnevJPs1Ye6TjjJwdik5P
o/bKiIz+Fq8=
-----END CERTIFICATE-----`;

const databaseUrl = Deno.env.get("ROOM_EQ_DATABASE_URL");
const gatewaySecret = Deno.env.get("ROOM_EQ_GATEWAY_SECRET");
if (!databaseUrl || !gatewaySecret) {
  throw new Error("Room EQ gateway secrets are not configured.");
}

const parsed = new URL(databaseUrl);
const databaseConfig = {
  hostname: parsed.hostname,
  port: Number(parsed.port || "5432"),
  database: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
  user: decodeURIComponent(parsed.username),
  password: decodeURIComponent(parsed.password),
  applicationName: "room-eq-gateway",
  tls: { enabled: true, enforce: true, caCertificates: [SUPABASE_CA] },
};

let databaseClient: Client | undefined;
let databaseQueue: Promise<unknown> = Promise.resolve();

function connectionFailure(error: unknown) {
  const e = error as { code?: string; fields?: { code?: string }; name?: string; message?: string };
  const code = e?.fields?.code ?? e?.code ?? "";
  return /^08/.test(code) || /^(57P01|57P02|57P03)$/.test(code)
    || /^(ConnectionError|ConnectionReset|ConnectionRefused|BrokenPipe|UnexpectedEof|TimedOut|NotConnected)$/.test(e?.name ?? "")
    || (!code && /connection|socket|broken pipe|unexpected eof|timed out|ECONN|EPIPE/i.test(e?.message ?? ""));
}

async function disconnectDatabase() {
  const previous = databaseClient;
  databaseClient = undefined;
  if (previous) await previous.end().catch(() => undefined);
}

// Serialize requests just as the original single-connection pool did. A failed
// lazy connection cannot consume a pool slot and block all subsequent calls.
async function withDatabase<T>(operation: (client: Client) => Promise<T>, readOnly: boolean): Promise<T> {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      let dispatched = false;
      try {
        if (!databaseClient) databaseClient = new Client(databaseConfig);
        await databaseClient.connect();
        await databaseClient.queryArray("select 1");
        dispatched = true;
        return await operation(databaseClient);
      } catch (error) {
        if (!connectionFailure(error) && dispatched) throw error;
        await disconnectDatabase();
        if (attempt >= 1 || (dispatched && !readOnly)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  };
  const result = databaseQueue.then(run, run);
  databaseQueue = result.catch(() => undefined);
  return result;
}

function readOnlyOperation(body: JsonRecord) {
  return body.kind === "auth"
    ? ["findOne", "findMany", "count"].includes(String(body.operation))
    : body.kind === "business" && ["health", "getMembership", "listOrganizations", "getSnapshot", "getAuthorizedSnapshot", "listTeam", "organizationHasEmail", "getMember", "countAdmins", "getInvitation"].includes(String(body.operation));
}

type JsonRecord = Record<string, unknown>;
type Where = {
  field: string;
  value: unknown;
  operator?: string;
  connector?: "AND" | "OR";
  mode?: "sensitive" | "insensitive";
};

const authColumns: Record<string, ReadonlySet<string>> = {
  room_eq_auth_user: new Set([
    "id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt",
  ]),
  room_eq_auth_session: new Set([
    "id", "expiresAt", "token", "createdAt", "updatedAt", "ipAddress",
    "userAgent", "userId",
  ]),
  room_eq_auth_account: new Set([
    "id", "accountId", "providerId", "userId", "accessToken", "refreshToken",
    "idToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "scope",
    "password", "createdAt", "updatedAt",
  ]),
  room_eq_auth_verification: new Set([
    "id", "identifier", "value", "expiresAt", "createdAt", "updatedAt",
  ]),
  room_eq_auth_rate_limit: new Set(["id", "key", "count", "lastRequest"]),
};

function identifier(value: string) {
  return `"${value.replaceAll('"', '""')}"`;
}

function modelTable(model: string) {
  if (!authColumns[model]) throw new Error("Unsupported Room EQ auth model.");
  return `room_eq_private.${identifier(model)}`;
}

function assertColumn(model: string, field: string) {
  if (!authColumns[model]?.has(field)) {
    throw new Error("Unsupported Room EQ auth field.");
  }
}

function normalizedValue(value: unknown) {
  return value instanceof Date ? value.toISOString() : value;
}

function buildWhere(model: string, where: Where[] | undefined, args: unknown[]) {
  if (!where?.length) return "true";
  return where.map((clause, index) => {
    assertColumn(model, clause.field);
    const column = identifier(clause.field);
    const operator = clause.operator ?? "eq";
    const connector = index === 0 ? "" : ` ${clause.connector === "OR" ? "OR" : "AND"} `;
    if (clause.value === null) {
      if (operator === "eq") return `${connector}${column} is null`;
      if (operator === "ne") return `${connector}${column} is not null`;
      throw new Error("Null supports only eq and ne.");
    }

    const left = clause.mode === "insensitive" ? `lower(${column}::text)` : column;
    const add = (value: unknown) => {
      args.push(normalizedValue(value));
      return `$${args.length}`;
    };
    let expression: string;
    if (operator === "in" || operator === "not_in") {
      if (!Array.isArray(clause.value)) throw new Error("in requires an array.");
      if (clause.value.length === 0) expression = operator === "in" ? "false" : "true";
      else {
        const values = clause.value.map(add).join(", ");
        expression = `${left} ${operator === "in" ? "in" : "not in"} (${values})`;
      }
    } else if (["contains", "starts_with", "ends_with"].includes(operator)) {
      const raw = String(clause.value);
      const pattern = operator === "contains" ? `%${raw}%` : operator === "starts_with" ? `${raw}%` : `%${raw}`;
      const placeholder = add(clause.mode === "insensitive" ? pattern.toLowerCase() : pattern);
      expression = `${left} like ${placeholder}`;
    } else {
      const sqlOperator: Record<string, string> = {
        eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=",
      };
      if (!sqlOperator[operator]) throw new Error("Unsupported Room EQ auth operator.");
      const value = clause.mode === "insensitive" ? String(clause.value).toLowerCase() : clause.value;
      expression = `${left} ${sqlOperator[operator]} ${add(value)}`;
    }
    return connector + expression;
  }).join("");
}

function normalizeJson(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalizeJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeJson(item)]));
  }
  return value;
}

async function authOperation(client: Client, body: JsonRecord) {
  const operation = String(body.operation ?? "");
  const model = String(body.model ?? "");
  const payload = (body.payload ?? {}) as JsonRecord;
  const table = modelTable(model);
  const args: unknown[] = [];
  const where = buildWhere(model, payload.where as Where[] | undefined, args);

  if (operation === "create") {
    const data = (payload.data ?? {}) as JsonRecord;
    const keys = Object.keys(data);
    if (!keys.length) throw new Error("Room EQ auth create requires data.");
    keys.forEach((key) => assertColumn(model, key));
    const values = keys.map((key) => {
      args.push(normalizedValue(data[key]));
      return `$${args.length}`;
    });
    const insert = () => client.queryObject(
      `insert into ${table} (${keys.map(identifier).join(", ")}) values (${values.join(", ")}) returning *`,
      args,
    );
    if (model !== "room_eq_auth_session" || typeof data.userId !== "string") {
      const result = await insert();
      return result.rows[0] ?? null;
    }

    await client.queryArray("begin");
    try {
      await client.queryArray(
        `delete from room_eq_private.room_eq_auth_session where "userId" = $1`,
        [data.userId],
      );
      const result = await insert();
      await client.queryArray("commit");
      return result.rows[0] ?? null;
    } catch (error) {
      await client.queryArray("rollback");
      throw error;
    }
  }

  if (operation === "findOne") {
    const result = await client.queryObject(`select * from ${table} where ${where} limit 1`, args);
    return result.rows[0] ?? null;
  }

  if (operation === "findMany") {
    const sort = payload.sortBy as { field?: string; direction?: string } | undefined;
    let order = "";
    if (sort?.field) {
      assertColumn(model, sort.field);
      order = ` order by ${identifier(sort.field)} ${sort.direction === "desc" ? "desc" : "asc"}`;
    }
    const limit = Math.min(Math.max(Number(payload.limit ?? 100), 1), 500);
    const offset = Math.max(Number(payload.offset ?? 0), 0);
    const result = await client.queryObject(
      `select * from ${table} where ${where}${order} limit ${limit} offset ${offset}`,
      args,
    );
    return result.rows;
  }

  if (operation === "count") {
    const result = await client.queryObject<{ count: bigint }>(
      `select count(*)::bigint as count from ${table} where ${where}`,
      args,
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  if (["update", "updateMany", "incrementOne"].includes(operation)) {
    if (where === "true") throw new Error("Room EQ auth update requires a predicate.");
    const assignments: string[] = [];
    if (operation === "incrementOne") {
      const increment = (payload.increment ?? {}) as Record<string, number>;
      for (const [key, value] of Object.entries(increment)) {
        assertColumn(model, key);
        args.push(value);
        assignments.push(`${identifier(key)} = ${identifier(key)} + $${args.length}`);
      }
      for (const [key, value] of Object.entries((payload.set ?? {}) as JsonRecord)) {
        assertColumn(model, key);
        args.push(normalizedValue(value));
        assignments.push(`${identifier(key)} = $${args.length}`);
      }
    } else {
      for (const [key, value] of Object.entries((payload.update ?? {}) as JsonRecord)) {
        assertColumn(model, key);
        args.push(normalizedValue(value));
        assignments.push(`${identifier(key)} = $${args.length}`);
      }
    }
    if (!assignments.length) throw new Error("Room EQ auth update requires data.");
    if (operation === "updateMany") {
      const result = await client.queryObject(
        `update ${table} set ${assignments.join(", ")} where ${where}`,
        args,
      );
      return result.rowCount;
    }
    const result = await client.queryObject(
      `update ${table} set ${assignments.join(", ")} where ctid = (select ctid from ${table} where ${where} limit 1) returning *`,
      args,
    );
    return result.rows[0] ?? null;
  }

  if (["delete", "deleteMany", "consumeOne"].includes(operation)) {
    if (where === "true") throw new Error("Room EQ auth delete requires a predicate.");
    if (operation === "deleteMany") {
      const result = await client.queryObject(`delete from ${table} where ${where}`, args);
      return result.rowCount;
    }
    const returning = operation === "consumeOne" ? " returning *" : "";
    const result = await client.queryObject(
      `delete from ${table} where ctid = (select ctid from ${table} where ${where} limit 1)${returning}`,
      args,
    );
    return operation === "consumeOne" ? result.rows[0] ?? null : null;
  }

  throw new Error("Unsupported Room EQ auth operation.");
}

async function businessOperation(client: Client, body: JsonRecord) {
  const operation = String(body.operation ?? "");
  const input = (body.payload ?? {}) as Record<string, string | number | boolean | null>;
  if (operation === "health") {
    await client.queryArray("select 1");
    return true;
  }
  if (operation === "recordActivity") {
    await client.queryArray(
      `insert into room_eq_private.room_eq_user_activity (user_id, last_active_at)
       values ($1::uuid, statement_timestamp())
       on conflict (user_id) do update set last_active_at = excluded.last_active_at
       where room_eq_user_activity.last_active_at <= excluded.last_active_at - interval '1 minute'`,
      [input.userId],
    );
    return true;
  }
  if (operation === "getMembership") {
    return (await client.queryObject(
      `select id, organization_id, user_id, email, role, created_at
       from room_eq_private.room_eq_organization_members
       where organization_id = $1 and user_id = $2 limit 1`,
      [input.organizationId, input.userId],
    )).rows[0] ?? null;
  }
  if (operation === "listOrganizations") {
    return (await client.queryObject(
      `select organization.id, organization.name, membership.role,
              organization.created_by = membership.user_id as is_owner,
              count(all_members.id)::integer as member_count
       from room_eq_private.room_eq_organization_members membership
       join room_eq_private.room_eq_organizations organization
         on organization.id = membership.organization_id
       left join room_eq_private.room_eq_organization_members all_members
         on all_members.organization_id = organization.id
       where membership.user_id = $1
       group by organization.id, organization.name, organization.created_by,
                membership.user_id, membership.role, membership.created_at
       order by membership.created_at`,
      [input.userId],
    )).rows;
  }
  if (operation === "createOrganization") {
    await client.queryArray("begin");
    try {
      const organization = (await client.queryObject<{ id: string; name: string }>(
        `insert into room_eq_private.room_eq_organizations (name, created_by)
         values ($1, $2) returning id, name`,
        [input.name, input.userId],
      )).rows[0];
      await client.queryArray(
        `insert into room_eq_private.room_eq_organization_members
         (organization_id, user_id, email, role) values ($1, $2, $3, 'admin')`,
        [organization.id, input.userId, input.email],
      );
      await client.queryArray("commit");
      return organization;
    } catch (error) {
      await client.queryArray("rollback");
      throw error;
    }
  }
  if (operation === "getSnapshot") {
    const [organization, members, subscription] = await Promise.all([
      client.queryObject(
        `select organization.id, organization.name, organization.created_by,
                owner.email as owner_email
         from room_eq_private.room_eq_organizations organization
         left join room_eq_private.room_eq_organization_members owner
           on owner.organization_id = organization.id
          and owner.user_id = organization.created_by
         where organization.id = $1`,
        [input.organizationId],
      ),
      client.queryObject<{ member_count: number }>(`select count(*)::integer as member_count from room_eq_private.room_eq_organization_members where organization_id = $1`, [input.organizationId]),
      client.queryObject(`select * from room_eq_private.room_eq_subscriptions where organization_id = $1`, [input.organizationId]),
    ]);
    return { organization: organization.rows[0] ?? null, member_count: members.rows[0]?.member_count ?? 0, subscription: subscription.rows[0] ?? null };
  }
  if (operation === "getAuthorizedSnapshot") {
    const membership = await client.queryObject(
      `select 1
       from room_eq_private.room_eq_organization_members
       where organization_id = $1 and user_id = $2
       limit 1`,
      [input.organizationId, input.userId],
    );
    if (!membership.rows[0]) return null;
    const [organization, members, subscription] = await Promise.all([
      client.queryObject(
        `select organization.id, organization.name, organization.created_by,
                owner.email as owner_email
         from room_eq_private.room_eq_organizations organization
         left join room_eq_private.room_eq_organization_members owner
           on owner.organization_id = organization.id
          and owner.user_id = organization.created_by
         where organization.id = $1`,
        [input.organizationId],
      ),
      client.queryObject<{ member_count: number }>(
        `select count(*)::integer as member_count
         from room_eq_private.room_eq_organization_members
         where organization_id = $1`,
        [input.organizationId],
      ),
      client.queryObject(
        `select * from room_eq_private.room_eq_subscriptions where organization_id = $1`,
        [input.organizationId],
      ),
    ]);
    return {
      organization: organization.rows[0] ?? null,
      member_count: members.rows[0]?.member_count ?? 0,
      subscription: subscription.rows[0] ?? null,
    };
  }
  if (operation === "listTeam") {
    const [members, invitations] = await Promise.all([
      client.queryObject(
        `select member.id, member.organization_id, member.user_id, member.email,
                member.role, member.created_at,
                member.user_id = organization.created_by as is_owner
         from room_eq_private.room_eq_organization_members member
         join room_eq_private.room_eq_organizations organization
           on organization.id = member.organization_id
         where member.organization_id = $1
         order by member.created_at`,
        [input.organizationId],
      ),
      client.queryObject(`select id, email, role, expires_at, created_at from room_eq_private.room_eq_invitations where organization_id = $1 and accepted_at is null and revoked_at is null and expires_at > now() order by created_at`, [input.organizationId]),
    ]);
    return { members: members.rows, invitations: invitations.rows };
  }
  if (operation === "organizationHasEmail") {
    return Boolean((await client.queryObject<{ exists: boolean }>(
      `select exists(select 1 from room_eq_private.room_eq_organization_members where organization_id = $1 and email = $2) as exists`,
      [input.organizationId, input.email],
    )).rows[0]?.exists);
  }
  if (operation === "createInvitation") {
    return (await client.queryObject(
      `insert into room_eq_private.room_eq_invitations
       (organization_id, email, role, token_hash, invited_by, expires_at)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [input.organizationId, input.email, input.role, input.tokenHash, input.userId, input.expiresAt],
    )).rows[0];
  }
  if (operation === "revokeInvitation") {
    await client.queryArray(`update room_eq_private.room_eq_invitations set revoked_at = now() where id = $1 and organization_id = $2 and accepted_at is null`, [input.invitationId, input.organizationId]);
    return true;
  }
  if (operation === "getMember") {
    return (await client.queryObject(`select id, user_id, role from room_eq_private.room_eq_organization_members where id = $1 and organization_id = $2`, [input.memberId, input.organizationId])).rows[0] ?? null;
  }
  if (operation === "countAdmins") {
    return Number((await client.queryObject<{ count: bigint }>(`select count(*)::bigint as count from room_eq_private.room_eq_organization_members where organization_id = $1 and role = 'admin'`, [input.organizationId])).rows[0]?.count ?? 0);
  }
  if (operation === "removeMember") {
    await client.queryArray(`delete from room_eq_private.room_eq_organization_members where id = $1 and organization_id = $2`, [input.memberId, input.organizationId]);
    return true;
  }
  if (operation === "getInvitation") {
    return (await client.queryObject(`select id, organization_id, email, role, expires_at, accepted_at, revoked_at from room_eq_private.room_eq_invitations where token_hash = $1`, [input.tokenHash])).rows[0] ?? null;
  }
  if (operation === "acceptInvitation") {
    await client.queryArray("begin");
    try {
      await client.queryArray(
        `insert into room_eq_private.room_eq_organization_members (organization_id, user_id, email, role)
         values ($1, $2, $3, $4) on conflict (organization_id, user_id) do nothing`,
        [input.organizationId, input.userId, input.email, input.role],
      );
      const accepted = await client.queryArray(
        `update room_eq_private.room_eq_invitations set accepted_at = now(), accepted_by = $1
         where id = $2 and accepted_at is null and revoked_at is null`,
        [input.userId, input.invitationId],
      );
      if (accepted.rowCount !== 1) throw new Error("INVITATION_INACTIVE");
      await client.queryArray("commit");
      return true;
    } catch (error) {
      await client.queryArray("rollback");
      throw error;
    }
  }
  if (operation === "writeBilling") {
    await client.queryArray(
      `insert into room_eq_private.room_eq_subscriptions (
        organization_id, stripe_customer_id, stripe_subscription_id, plan, cycle,
        status, current_period_end, included_users, additional_seats,
        seat_limit_exceeded, updated_at
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())
      on conflict (organization_id) do update set
        stripe_customer_id=excluded.stripe_customer_id,
        stripe_subscription_id=excluded.stripe_subscription_id,
        plan=excluded.plan, cycle=excluded.cycle, status=excluded.status,
        current_period_end=excluded.current_period_end,
        included_users=excluded.included_users,
        additional_seats=excluded.additional_seats,
        seat_limit_exceeded=excluded.seat_limit_exceeded, updated_at=now()`,
      [input.organizationId, input.customerId, input.subscriptionId, input.plan, input.cycle, input.status, input.currentPeriodEnd, input.includedUsers, input.additionalSeats ?? 0, input.seatLimitExceeded ?? false],
    );
    return true;
  }
  throw new Error("Unsupported Room EQ business operation.");
}

function constantTimeEqual(left: string, right: string) {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let mismatch = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    mismatch |= (a[index % a.length] ?? 0) ^ (b[index % b.length] ?? 0);
  }
  return mismatch === 0;
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const suppliedSecret = request.headers.get("x-room-eq-gateway-secret") ?? "";
  if (!suppliedSecret || !constantTimeEqual(suppliedSecret, gatewaySecret)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json() as JsonRecord;
    const data = await withDatabase((client) => body.kind === "auth"
      ? authOperation(client, body)
      : body.kind === "business"
        ? businessOperation(client, body)
        : Promise.reject(new Error("Unsupported Room EQ gateway request.")), readOnlyOperation(body));
    return Response.json({ data: normalizeJson(data) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Room EQ gateway request failed.";
    const candidate = error as {
      code?: unknown;
      fields?: { code?: unknown };
    };
    const code = typeof candidate?.code === "string"
      ? candidate.code
      : typeof candidate?.fields?.code === "string"
        ? candidate.fields.code
        : undefined;
    console.error("Room EQ gateway request failed:", message);
    return Response.json({ error: message, ...(code ? { code } : {}) }, { status: 500 });
  }
});

