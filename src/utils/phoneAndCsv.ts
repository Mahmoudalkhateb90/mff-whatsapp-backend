export interface ParsedContactItem {
  phone: string;
  message?: string;
}

const PHONE_HEADERS = [
  // English
  'phone',
  'mobile',
  'number',
  'whatsapp',
  'tel',
  // Arabic
  'الرقم',
  'رقم',
  'الهاتف',
  'الجوال',
  'واتساب',
  // Spanish
  'telefono',
  'numero',
  'celular',
  'movil'
];

const MESSAGE_HEADERS = [
  // English
  'message',
  'text',
  'content',
  // Arabic
  'الرسالة',
  'نص الرسالة',
  'نص_الرسالة',
  // Spanish
  'mensaje',
  'texto',
  'contenido'
];

/**
 * Converts Arabic-Indic / Eastern Arabic numerals to ASCII digits.
 */
export function normalizeNumerals(value: string): string {
  return value
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

/**
 * Normalizes a header string by stripping BOM, quotes, whitespace, and diacritics (accents).
 */
function normalizeHeader(header: string): string {
  return header
    .replace(/^\uFEFF/, '')
    .replace(/^"|"$/g, '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Sanitizes international phone numbers from any country (e.g. Jordan +962, Peru +51, UAE +971).
 * Strips spaces, dashes, parentheses, '+' signs, and converts '00' IDD prefix if present,
 * strictly preserving the full international country code without hardcoding any default country code.
 */
export function sanitizeInternationalPhone(rawInput: string): string {
  if (!rawInput) return '';
  let cleaned = normalizeNumerals(String(rawInput)).trim();
  // Explicitly strip +, spaces, dashes, parentheses, and dots, then any remaining non-digits
  cleaned = cleaned.replace(/[\s\-+().]/g, '').replace(/\D/g, '');
  // Convert international '00' prefix (e.g. 0051...) to standard E.164 digits (51...)
  if (cleaned.startsWith('00') && cleaned.length > 9) {
    cleaned = cleaned.slice(2);
  }
  return cleaned;
}

/**
 * Parses CSV/TSV text with UTF-8 BOM stripping and support for English, Arabic, and Spanish headers.
 */
export function parseContactsCsv(rawText: string): ParsedContactItem[] {
  const text = (rawText || '').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return [];

  const parseRow = (line: string, delimiter: string): string[] => {
    const cols: string[] = [];
    let cur = '';
    let insideQuote = false;

    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === '"') {
        if (insideQuote && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          insideQuote = !insideQuote;
        }
      } else if (char === delimiter && !insideQuote) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += char;
      }
    }
    cols.push(cur.trim());
    return cols;
  };

  const firstLine = lines[0];
  const delimiter = firstLine.includes(';') ? ';' : firstLine.includes('\t') ? '\t' : ',';
  const headerCols = parseRow(firstLine, delimiter);

  let phoneColIdx = -1;
  let messageColIdx = -1;
  let startIndex = 0;

  headerCols.forEach((col, idx) => {
    const colClean = normalizeHeader(col);
    if (phoneColIdx === -1 && PHONE_HEADERS.some((h) => colClean === h || colClean.includes(h))) {
      phoneColIdx = idx;
    }
    if (messageColIdx === -1 && MESSAGE_HEADERS.some((h) => colClean === h || colClean.includes(h))) {
      messageColIdx = idx;
    }
  });

  if (phoneColIdx !== -1 || messageColIdx !== -1) {
    startIndex = 1;
    if (phoneColIdx === -1) phoneColIdx = 0;
    if (messageColIdx === -1 && headerCols.length > 1) messageColIdx = 1;
  } else {
    phoneColIdx = 0;
    messageColIdx = 1;
    startIndex = 0;
  }

  const items: ParsedContactItem[] = [];
  for (let i = startIndex; i < lines.length; i++) {
    const row = parseRow(lines[i], delimiter);
    const cleanPhone = sanitizeInternationalPhone(row[phoneColIdx] || '');
    let customMessage = '';
    if (messageColIdx !== -1 && row[messageColIdx]) {
      customMessage = row[messageColIdx].replace(/^"|"$/g, '').trim();
    }

    if (cleanPhone.length >= 7) {
      items.push({ phone: cleanPhone, message: customMessage || undefined });
    }
  }

  return items;
}
