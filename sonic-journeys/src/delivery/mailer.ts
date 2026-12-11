import nodemailer from "nodemailer";

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface Mailer {
  send(msg: MailMessage): Promise<{ messageId: string }>;
}

export interface SmtpOptions {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
}

/** SMTP transport (works with Gmail + an app password, Fastmail, Postmark/Resend SMTP, etc.). */
export class SmtpMailer implements Mailer {
  private readonly transport: ReturnType<typeof nodemailer.createTransport>;

  constructor(private readonly opts: SmtpOptions) {
    this.transport = nodemailer.createTransport({
      host: opts.host,
      port: opts.port,
      secure: opts.port === 465,
      auth: { user: opts.user, pass: opts.pass },
    });
  }

  async send(msg: MailMessage) {
    const info = await this.transport.sendMail({ from: this.opts.from, to: msg.to, subject: msg.subject, html: msg.html, text: msg.text });
    // The server accepted the message only if the recipient is not in `rejected`.
    if (info.rejected?.length) throw new Error(`SMTP rejected recipient(s): ${info.rejected.join(", ")}`);
    return { messageId: String(info.messageId) };
  }
}
