import { existsSync } from 'node:fs';

const WINDOWS_NIRMALA_TTC = 'C:\\Windows\\Fonts\\Nirmala.ttc';

export function registerReceiptFonts(doc: PDFKit.PDFDocument): {
  regular: string;
  bold: string;
  hasGujarati: boolean;
} {
  if (existsSync(WINDOWS_NIRMALA_TTC)) {
    try {
      doc.registerFont('ReceiptRegular', WINDOWS_NIRMALA_TTC, 'NirmalaUI');
      doc.registerFont('ReceiptBold', WINDOWS_NIRMALA_TTC, 'NirmalaUI-Bold');
      return {
        regular: 'ReceiptRegular',
        bold: 'ReceiptBold',
        hasGujarati: true,
      };
    } catch {
      // Fallback to built-in Helvetica if font family loading fails
    }
  }
  return {
    regular: 'Helvetica',
    bold: 'Helvetica-Bold',
    hasGujarati: false,
  };
}

export function formatPeriodMonthYearUpper(period: string): string {
  const [year, month] = period.split('-').map(Number);
  if (!year || !month) return period.toUpperCase();
  return new Intl.DateTimeFormat('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
    .format(new Date(Date.UTC(year, month - 1, 1)))
    .toUpperCase();
}

export function formatReceiptDateDDMMYYYY(isoDate: string): string {
  return new Date(isoDate).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

function wordsUnderThousand(value: number): string {
  const ones = [
    '',
    'One',
    'Two',
    'Three',
    'Four',
    'Five',
    'Six',
    'Seven',
    'Eight',
    'Nine',
    'Ten',
    'Eleven',
    'Twelve',
    'Thirteen',
    'Fourteen',
    'Fifteen',
    'Sixteen',
    'Seventeen',
    'Eighteen',
    'Nineteen',
  ];
  const tens = [
    '',
    '',
    'Twenty',
    'Thirty',
    'Forty',
    'Fifty',
    'Sixty',
    'Seventy',
    'Eighty',
    'Ninety',
  ];
  const words: string[] = [];
  let remaining = value;
  if (remaining >= 100) {
    words.push(`${ones[Math.floor(remaining / 100)]} Hundred`);
    remaining %= 100;
  }
  if (remaining >= 20) {
    words.push(tens[Math.floor(remaining / 10)]);
    if (remaining % 10) words.push(ones[remaining % 10]);
  } else if (remaining > 0) {
    words.push(ones[remaining]);
  }
  return words.join(' ');
}

export function amountInEnglishWords(amount: number): string {
  let remainder = Math.floor(amount);
  if (remainder === 0) return 'Rupees Zero Only';
  const groups: Array<[number, string]> = [
    [10_000_000, 'Crore'],
    [100_000, 'Lakh'],
    [1_000, 'Thousand'],
  ];
  const words: string[] = [];
  for (const [divisor, label] of groups) {
    const count = Math.floor(remainder / divisor);
    if (count) {
      words.push(`${wordsUnderThousand(count)} ${label}`);
      remainder %= divisor;
    }
  }
  if (remainder) words.push(wordsUnderThousand(remainder));
  const paise = Math.round((amount - Math.floor(amount)) * 100);
  return `Rupees ${words.join(' ')}${paise ? ` and ${wordsUnderThousand(paise)} Paise` : ''} Only`;
}
