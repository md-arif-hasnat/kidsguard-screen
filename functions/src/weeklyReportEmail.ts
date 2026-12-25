import {createHash} from "crypto";

export type WeeklyEmailOutcome =
  "disabled" | "invalid-recipient" | "duplicate" | "sent" | "failed";

export interface WeeklyEmailDependencies {
  // Must acquire the durable claim atomically across invocations.
  claim: (key: string) => Promise<boolean>;
  send: (message: {from: string; to: string[]; subject: string; html: string},
    idempotencyKey: string) => Promise<{error: unknown}>;
  finish: (key: string, state: "sent" | "failed") => Promise<void>;
}

export function configuredWeeklyReportSender(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const from = value.trim();
  const address = from.match(/<([^<>]+)>$/)?.[1] ?? from;
  // Never run the automatic weekly report against the Resend testing domain.
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address) ||
      /@resend\.dev$/i.test(address)) return null;
  return from;
}

export function normalizeWeeklyRecipient(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ? email : null;
}

export async function deliverWeeklyReportEmail(
  sender: string | null,
  recipient: unknown,
  reportId: string,
  deps: WeeklyEmailDependencies
): Promise<WeeklyEmailOutcome> {
  const from = configuredWeeklyReportSender(sender);
  if (!from) return "disabled";
  const email = normalizeWeeklyRecipient(recipient);
  if (!email || !/^\d{4}-\d{2}-\d{2}$/.test(reportId)) return "invalid-recipient";
  // One neutral reminder per verified inbox/week, regardless of family count.
  const key = createHash("sha256").update(JSON.stringify([reportId, email])).digest("hex");
  if (!(await deps.claim(key))) return "duplicate";

  let state: "sent" | "failed" = "failed";
  try {
    const response = await deps.send({
      from,
      to: [email],
      subject: "Your KidsGuard weekly safety report",
      html: '<p>Your weekly safety report is ready. Sign in to KidsGuard to view ' +
        'reports for the families you are authorized to access.</p>' +
        '<p><a href="https://kidsguard-screen.vercel.app/reports?week=' +
        encodeURIComponent(reportId) + '">Open weekly reports</a></p>',
    }, "weekly-report-" + key);
    if (!response.error) state = "sent";
  } catch {
    // An ambiguous result must not release the claim and cause a burst of retries.
  }
  await deps.finish(key, state);
  return state;
}
