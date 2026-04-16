import { Contract } from "./types.js";

interface CalendarOptions {
  calendarName: string;
  productId?: string;
}

const textEncoder = new TextEncoder();

export function buildContractExpiryCalendar(
  contracts: Contract[],
  options: CalendarOptions
): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${escapeText(options.productId ?? "-//Contract Expiry ICS//CN")}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(options.calendarName)}`,
    `X-WR-CALDESC:${escapeText("合同到期提醒日历")}`,
    ...contracts.flatMap(buildEvent),
    "END:VCALENDAR"
  ];

  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}

function buildEvent(contract: Contract): string[] {
  const timestamp = formatUtcDate(new Date());
  const eventStart = formatUtcDate(contract.expiresAt);
  const eventEnd = formatUtcDate(addMinutes(contract.expiresAt, 30));
  const summary = `合同到期提醒：${contract.userName}`;
  const description = [
    `用户名：${contract.userName}`,
    `到期时间：${contract.expiresAt.toISOString()}`,
    `合同简述：${contract.description}`,
    `合同编号：${contract.id}`
  ].join("\n");
  const alarmDescription = `${contract.userName} 的合同即将到期：${contract.description}`;

  return [
    "BEGIN:VEVENT",
    `UID:${escapeText(contract.id)}@contract-expiry-ics`,
    `DTSTAMP:${timestamp}`,
    `DTSTART:${eventStart}`,
    `DTEND:${eventEnd}`,
    `SUMMARY:${escapeText(summary)}`,
    `DESCRIPTION:${escapeText(description)}`,
    "STATUS:CONFIRMED",
    "TRANSP:OPAQUE",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    `TRIGGER:${formatAlarmTrigger(contract.reminderDaysBefore)}`,
    `DESCRIPTION:${escapeText(alarmDescription)}`,
    "END:VALARM",
    "END:VEVENT"
  ];
}

function formatUtcDate(date: Date): string {
  const year = date.getUTCFullYear().toString().padStart(4, "0");
  const month = (date.getUTCMonth() + 1).toString().padStart(2, "0");
  const day = date.getUTCDate().toString().padStart(2, "0");
  const hour = date.getUTCHours().toString().padStart(2, "0");
  const minute = date.getUTCMinutes().toString().padStart(2, "0");
  const second = date.getUTCSeconds().toString().padStart(2, "0");
  return `${year}${month}${day}T${hour}${minute}${second}Z`;
}

function formatAlarmTrigger(daysBefore: number): string {
  if (!Number.isInteger(daysBefore) || daysBefore < 0) {
    throw new Error(`Invalid reminder_days_before value: ${daysBefore}`);
  }

  return daysBefore === 0 ? "-PT0M" : `-P${daysBefore}D`;
}

function escapeText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,");
}

function foldLine(line: string): string {
  const chunks: string[] = [];
  let current = "";

  for (const char of line) {
    const candidate = current + char;
    if (textEncoder.encode(candidate).length > 75) {
      chunks.push(current);
      current = char;
    } else {
      current = candidate;
    }
  }

  chunks.push(current);
  return chunks.map((chunk, index) => (index === 0 ? chunk : ` ${chunk}`)).join("\r\n");
}

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60 * 1000);
}
