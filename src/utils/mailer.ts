import fs from "fs";
import type { Attachment } from "nodemailer/lib/mailer";
import {
  SendMailOptions,
  createTransport,
  getTestMessageUrl,
} from "nodemailer";
import { Resend } from "resend";
import {
  MAILER_EMAIL,
  MAILER_PASSWORD,
  MAILER_TRANSPORT_HOST,
  MAILER_TRANSPORT_PORT,
  MAILER_TRANSPORT_SECURE,
  RESEND_API_KEY,
} from "../config";

const resendClient = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

const FROM_ADDRESS = "FoxPassport <onboarding@foxpassport.com>";

export async function sendSmtpEmail({
  to,
  subject,
  text,
  html,
  attachments,
}: {
  to: string;
  subject: string;
  text?: string;
  html?: string;
  attachments?: Attachment[];
}): Promise<string> {
  const transporter = createTransport({
    host: MAILER_TRANSPORT_HOST,
    port: MAILER_TRANSPORT_PORT,
    secure: MAILER_TRANSPORT_SECURE,
    auth: {
      user: MAILER_EMAIL,
      pass: MAILER_PASSWORD,
    },
  });

  const mailOptions: SendMailOptions = {
    from: `Fox Passport Republic <${MAILER_EMAIL}>`,
    to,
    subject,
  };

  if (text) {
    mailOptions.text = text;
  }

  if (html) {
    mailOptions.html = html;
  }

  if (attachments) {
    mailOptions.attachments = attachments;
  }

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log("Email sent successfully to", to);
    // Ethereal never delivers anywhere real — this is the only way to see
    // what was sent. getTestMessageUrl returns false for a non-Ethereal
    // transport, so this is a no-op against a real provider.
    const previewUrl = getTestMessageUrl(info);
    if (previewUrl) {
      console.log("Ethereal preview:", previewUrl);
    }
    return "Email sent successfully";
  } catch (error) {
    console.error("Error sending email:", error);
    throw error;
  }
}

export async function sendEmail({
  to,
  subject,
  text,
  html,
  attachments,
}: {
  to: string;
  subject: string;
  text?: string;
  html?: string;
  attachments?: Attachment[];
}): Promise<string> {
  if (resendClient) {
    try {
      // Resend reports a refused email (unverified domain, bad key) in
      // `error`; it does not throw. Unchecked, every refusal was logged as
      // sent and the SMTP fallback never ran (api#332).
      const { error } = await resendClient.emails.send({
        from: FROM_ADDRESS,
        to,
        subject,
        html: html ?? text ?? "",
        // Resend names nodemailer's `cid` `contentId` and needs the bytes.
        attachments: attachments?.map((a) => ({
          filename: typeof a.filename === "string" ? a.filename : undefined,
          content:
            typeof a.content === "string" || Buffer.isBuffer(a.content)
              ? a.content
              : typeof a.path === "string"
                ? fs.readFileSync(a.path)
                : undefined,
          contentType: a.contentType,
          contentId: a.cid,
        })),
      });
      if (error) throw new Error(`${error.name}: ${error.message}`);
      console.log(`Resend email sent to ${to}: ${subject}`);
      return "Email sent successfully";
    } catch (error) {
      console.error(`Resend email failed to ${to}:`, error);
      // Preserve the SMTP fallback for deployments that have a Resend key but
      // temporarily hit provider-side issues. A provider outage should not
      // silently swallow the real message on the primary email path.
    }
  }

  return sendSmtpEmail({ to, subject, text, html, attachments });
}
