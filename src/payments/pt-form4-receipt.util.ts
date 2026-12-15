import { existsSync } from 'node:fs';

const WINDOWS_NIRMALA_TTC = 'C:\\Windows\\Fonts\\Nirmala.ttc';

export interface Form4ReceiptEmployeeLine {
  empCode?: string;
  employeeName: string;
  salary?: number;
  ptAmount: number;
  remark?: string;
}

export interface Form4ReceiptPdfInput {
  receiptNumber: string;
  receiptDateIso: string;
  period: string;
  headerLocation: string;
  unitName: string;
  unitAddress: string;
  sealTitle: string;
  paymentMode: string;
  transactionId: string;
  challanNumber?: string;
  submissionNo?: string;
  signatoryName?: string;
  signatoryOffice?: string;
  signatoryDistrict?: string;
  totalEmployees: number;
  applicableEmployees: number;
  totalPtAmount: number;
  lateFee?: number;
  interest?: number;
  adjustments?: number;
  totalAmountPaid: number;
  employees: Form4ReceiptEmployeeLine[];
}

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

const GUJARATI_0_TO_99: readonly string[] = [
  'શૂન્ય',
  'એક',
  'બે',
  'ત્રણ',
  'ચાર',
  'પાંચ',
  'છ',
  'સાત',
  'આઠ',
  'નવ',
  'દસ',
  'અગિયાર',
  'બાર',
  'તેર',
  'ચૌદ',
  'પંદર',
  'સોળ',
  'સત્તર',
  'અઢાર',
  'ઓગણીસ',
  'વીસ',
  'એકવીસ',
  'બાવીસ',
  'તેવીસ',
  'ચોવીસ',
  'પચ્ચીસ',
  'છવ્વીસ',
  'સત્તાવીસ',
  'અઠ્ઠાવીસ',
  'ઓગણત્રીસ',
  'ત્રીસ',
  'એકત્રીસ',
  'બત્રીસ',
  'તેત્રીસ',
  'ચોત્રીસ',
  'પાંત્રીસ',
  'છત્રીસ',
  'સાડત્રીસ',
  'આડત્રીસ',
  'ઓગણચાળીસ',
  'ચાળીસ',
  'એકતાળીસ',
  'બેતાળીસ',
  'તેતાળીસ',
  'ચુંમાળીસ',
  'પિસ્તાળીસ',
  'છેતાળીસ',
  'સુડતાળીસ',
  'અડતાળીસ',
  'ઓગણપચાસ',
  'પચાસ',
  'એકાવન',
  'બાવન',
  'ત્રેપન',
  'ચોપન',
  'પંચાવન',
  'છપ્પન',
  'સત્તાવન',
  'અઠ્ઠાવન',
  'ઓગણસાઠ',
  'સાઠ',
  'એકસઠ',
  'બાસઠ',
  'ત્રેસઠ',
  'ચોસઠ',
  'પાંસઠ',
  'છાસઠ',
  'સડસઠ',
  'અડસઠ',
  'ઓગણસિત્તેર',
  'સિત્તેર',
  'ઇકોતેર',
  'બોતેર',
  'તોતેર',
  'ચુમોતેર',
  'પંચોતેર',
  'છોતેર',
  'સિત્યોતેર',
  'ઇઠ્યોતેર',
  'ઓગણએંસી',
  'એંસી',
  'એક્યાસી',
  'બ્યાસી',
  'ત્યાસી',
  'ચોર્યાસી',
  'પંચ્યાસી',
  'છ્યાસી',
  'સિત્યાસી',
  'અઠ્યાસી',
  'નેવ્યાસી',
  'નેવું',
  'એકાણું',
  'બાણું',
  'ત્રાણું',
  'ચોરાણું',
  'પંચાણું',
  'છન્નું',
  'સત્તાણું',
  'અઠ્ઠાણું',
  'નવ્વાણું',
];

const GUJARATI_HUNDREDS: readonly string[] = [
  '',
  'એકસો',
  'બસો',
  'ત્રણસો',
  'ચારસો',
  'પાંચસો',
  'છસો',
  'સાતસો',
  'આઠસો',
  'નવસો',
];

function gujaratiUnderThousand(value: number): string {
  const parts: string[] = [];
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  if (hundreds > 0) parts.push(GUJARATI_HUNDREDS[hundreds] ?? '');
  if (rest > 0) parts.push(GUJARATI_0_TO_99[rest] ?? '');
  return parts.join(' ');
}

export function amountInGujaratiWords(amount: number): string {
  let remainder = Math.floor(Math.max(0, amount));
  const paise = Math.round((Math.max(0, amount) - remainder) * 100);
  if (remainder === 0 && paise === 0) return 'શૂન્ય રૂપિયા પુરા';

  const words: string[] = [];
  const groups: Array<[number, string]> = [
    [10_000_000, 'કરોડ'],
    [100_000, 'લાખ'],
    [1_000, 'હજાર'],
  ];
  for (const [divisor, label] of groups) {
    const count = Math.floor(remainder / divisor);
    if (count > 0) {
      words.push(`${gujaratiUnderThousand(count)} ${label}`);
      remainder %= divisor;
    }
  }
  if (remainder > 0) {
    words.push(gujaratiUnderThousand(remainder));
  } else if (words.length === 0) {
    words.push('શૂન્ય');
  }

  if (paise > 0) {
    return `${words.join(' ')} રૂપિયા અને ${GUJARATI_0_TO_99[paise] ?? paise} પૈસા પુરા`;
  }
  return `${words.join(' ')} રૂપિયા પુરા`;
}

export function renderForm4ReceiptWithAnnexure(
  doc: PDFKit.PDFDocument,
  input: Form4ReceiptPdfInput,
): void {
  const fonts = registerReceiptFonts(doc);
  const left = 34;
  const right = doc.page.width - 34;
  const width = right - left;

  const dateShort = formatReceiptDateDDMMYYYY(input.receiptDateIso);
  const periodUpper = formatPeriodMonthYearUpper(input.period);
  const particulars = `${periodUpper} ${input.unitName.toUpperCase()} PROFESSIONAL TAX RECEIVE`;
  const amountWords = fonts.hasGujarati
    ? amountInGujaratiWords(input.totalAmountPaid)
    : amountInEnglishWords(input.totalAmountPaid);

  // Outer light border matching Form-4 slip
  doc
    .rect(left - 10, 20, width + 20, doc.page.height - 40)
    .lineWidth(0.6)
    .strokeColor('#cbd5e1')
    .stroke();

  // Top centered location / header + right-aligned "અન્ય"
  doc
    .fillColor('#0f172a')
    .font(fonts.bold)
    .fontSize(11.5)
    .text(input.headerLocation, left, 30, { width: width - 48, align: 'center' });
  doc
    .font(fonts.regular)
    .fontSize(8.5)
    .fillColor('#334155')
    .text(fonts.hasGujarati ? 'અન્ય' : 'OTHER', right - 44, 31, {
      width: 44,
      align: 'right',
    });

  // Title "પહોંચ" + Form-4 rule subtitle
  doc
    .font(fonts.bold)
    .fontSize(10.5)
    .fillColor('#0f172a')
    .text(fonts.hasGujarati ? 'પહોંચ' : 'OFFICIAL RECEIPT', left, 50);
  doc
    .font(fonts.regular)
    .fontSize(8)
    .fillColor('#334155')
    .text(
      fonts.hasGujarati
        ? '(પંચાયત હિસાબનો નમુનો ક્રમાંક-૪)(તબદિલ ન કરી શકાય તેવી અસલ પહોંચ જુઓ નિયમ-૫)'
        : '(Panchayat Account Form No. 4 — Non-Transferable Original Receipt, Rule 5)',
      left,
      64,
      { width: width - 110 },
    );

  // Left party key-value block (colons vertically aligned)
  const labelW = 54;
  const valueX = left + labelW;
  const valueW = width - 175;
  let y = 86;

  doc.font(fonts.regular).fontSize(9).fillColor('#334155');
  doc.text(fonts.hasGujarati ? 'શ્રી' : 'Shree', left, y, { width: labelW });
  doc
    .font(fonts.bold)
    .fillColor('#0f172a')
    .text(`:   ${input.unitName.toUpperCase()}`, valueX, y, { width: valueW });

  y += 18;
  doc.font(fonts.regular).fillColor('#334155');
  doc.text(fonts.hasGujarati ? 'ખાતું' : 'Account', left, y, { width: labelW });
  doc
    .fillColor('#0f172a')
    .text(
      fonts.hasGujarati ? ':   વ્યવસાય વેરો' : ':   Professional Tax',
      valueX,
      y,
      { width: valueW },
    );

  y += 18;
  doc.fillColor('#334155');
  doc.text(fonts.hasGujarati ? 'સરનામું' : 'Address', left, y, {
    width: labelW,
  });
  doc
    .font(fonts.bold)
    .fillColor('#0f172a')
    .text(`:   ${input.unitAddress.toUpperCase()}`, valueX, y, {
      width: valueW,
      height: 28,
      ellipsis: true,
    });

  // Circular blue official seal on top-right
  const sealX = right - 58;
  const sealY = 112;
  doc.save();
  doc.circle(sealX, sealY, 36).lineWidth(1.5).strokeColor('#1e40af').stroke();
  doc.circle(sealX, sealY, 32).lineWidth(0.5).strokeColor('#1e40af').stroke();
  doc
    .fillColor('#1e40af')
    .font(fonts.bold)
    .fontSize(6.5)
    .text(
      fonts.hasGujarati ? input.sealTitle : input.sealTitle.toUpperCase(),
      sealX - 29,
      sealY - 18,
      { width: 58, align: 'center', height: 12, ellipsis: true },
    )
    .text(
      fonts.hasGujarati ? 'વ્યવસાય વેરો' : 'PROFESSIONAL TAX',
      sealX - 29,
      sealY - 5,
      { width: 58, align: 'center' },
    )
    .fontSize(5.8)
    .text(
      fonts.hasGujarati ? '• ગુજરાત GIDC •' : 'VERIFIED PAID',
      sealX - 29,
      sealY + 8,
      { width: 58, align: 'center' },
    );
  doc.restore();

  // Subtle horizontal divider above 4-column table
  const tableTop = 160;
  doc
    .moveTo(left, tableTop)
    .lineTo(right, tableTop)
    .lineWidth(0.75)
    .strokeColor('#cbd5e1')
    .stroke();

  // Clean 4-column table matching paper sample
  const col1 = left;
  const col2 = left + 115;
  const col3 = left + 195;
  const col4 = right - 72;

  doc.font(fonts.bold).fontSize(9).fillColor('#0f172a');
  doc
    .text(fonts.hasGujarati ? 'પહોંચ નં.' : 'Receipt No.', col1, tableTop + 9, {
      width: 110,
    })
    .text(
      fonts.hasGujarati ? 'પહોંચ તારીખ' : 'Receipt Date',
      col2,
      tableTop + 9,
      { width: 76 },
    )
    .text(fonts.hasGujarati ? 'વિગત' : 'Particulars', col3, tableTop + 9, {
      width: col4 - col3 - 10,
      align: 'center',
    })
    .text(fonts.hasGujarati ? 'રકમ' : 'Amount', col4, tableTop + 9, {
      width: 72,
      align: 'right',
    });

  const rowY = tableTop + 31;
  doc
    .font(fonts.bold)
    .fontSize(8.8)
    .fillColor('#0f172a')
    .text(input.receiptNumber, col1, rowY, { width: 110, ellipsis: true })
    .font(fonts.regular)
    .text(dateShort, col2, rowY, { width: 76 })
    .text(particulars, col3, rowY, {
      width: col4 - col3 - 10,
      align: 'center',
      height: 36,
    })
    .font(fonts.bold)
    .text(String(input.totalAmountPaid), col4, rowY, {
      width: 72,
      align: 'right',
    });

  // Bottom horizontal divider below table row
  const tableBottom = 248;
  doc
    .moveTo(left, tableBottom)
    .lineTo(right, tableBottom)
    .lineWidth(0.75)
    .strokeColor('#94a3b8')
    .stroke();

  // Amount in words
  doc.font(fonts.regular).fontSize(8.8).fillColor('#0f172a');
  doc.text(
    `${fonts.hasGujarati ? 'કુલ રૂપિયા શબ્દોમાં' : 'Total in Words'}   : ${amountWords}`,
    left,
    262,
    { width: width - 20 },
  );

  // Bottom bank / cheque / signatory block
  const footerY = 290;
  doc.font(fonts.regular).fontSize(8).fillColor('#334155');
  doc.text(
    fonts.hasGujarati
      ? 'ચેકથી મળેલ નાણાં વસુલાત ને આધીન છે'
      : 'Subject to realisation of online/bank instrument',
    left,
    footerY,
    { width: 175 },
  );
  doc.text(
    `${fonts.hasGujarati ? 'બેંકનું નામ/ શાખા' : 'Mode / Bank'}  :  ${input.paymentMode}`,
    left + 185,
    footerY,
    { width: 185, ellipsis: true },
  );
  doc.text(
    `${fonts.hasGujarati ? 'ચેક નંબર/ તારીખ' : 'Txn ID / Date'}  :  ${input.transactionId} / ${dateShort}`,
    left + 185,
    footerY + 17,
    { width: 185, ellipsis: true },
  );

  // Signatory bottom-right
  doc
    .font('Helvetica-Oblique')
    .fontSize(11)
    .fillColor('#1e3a8a')
    .text(input.signatoryName || 'Authorised Officer', right - 152, footerY - 6, {
      width: 152,
      align: 'center',
      ellipsis: true,
    });
  doc
    .font(fonts.bold)
    .fontSize(8.3)
    .fillColor('#0f172a')
    .text(
      fonts.hasGujarati
        ? 'તલાટી-સહમંત્રી,'
        : 'Authorised Signatory,',
      right - 155,
      footerY + 12,
      { width: 155, align: 'center' },
    )
    .font(fonts.regular)
    .fontSize(8)
    .text(
      input.signatoryOffice ||
        (fonts.hasGujarati ? 'GIDC વ્યવસાય વેરો કચેરી' : 'GIDC PT Office'),
      right - 155,
      footerY + 25,
      { width: 155, align: 'center', ellipsis: true },
    )
    .text(
      input.signatoryDistrict || (fonts.hasGujarati ? 'ગુજરાત.' : 'Gujarat.'),
      right - 155,
      footerY + 37,
      { width: 155, align: 'center', ellipsis: true },
    );

  // Page 2+: Annexure Employee-wise PT Breakdown Schedule
  if (input.employees.length > 0) {
    renderEmployeeAnnexurePages(doc, fonts, input, periodUpper, dateShort);
  }
}

function renderEmployeeAnnexurePages(
  doc: PDFKit.PDFDocument,
  fonts: { regular: string; bold: string; hasGujarati: boolean },
  input: Form4ReceiptPdfInput,
  periodUpper: string,
  dateShort: string,
): void {
  const left = 34;
  const right = doc.page.width - 34;
  const width = right - left;

  const drawAnnexureHeader = (pageIndex: number) => {
    doc.addPage({ size: 'A5', layout: 'landscape', margin: 28 });
    doc
      .font(fonts.bold)
      .fontSize(10.5)
      .fillColor('#0f172a')
      .text('ANNEXURE — EMPLOYEE-WISE PT BREAKDOWN', left, 26, {
        width: width - 140,
      });
    doc
      .font(fonts.regular)
      .fontSize(8)
      .fillColor('#475569')
      .text(
        `Receipt: ${input.receiptNumber} · Schedule ${pageIndex}`,
        right - 165,
        28,
        { width: 165, align: 'right' },
      );

    const refParts = [
      `Unit: ${input.unitName}`,
      `Period: ${periodUpper}`,
      `Date: ${dateShort}`,
      input.challanNumber ? `Challan: ${input.challanNumber}` : '',
      input.submissionNo ? `Ref: ${input.submissionNo}` : '',
    ].filter(Boolean);
    doc
      .font(fonts.regular)
      .fontSize(7.5)
      .fillColor('#334155')
      .text(refParts.join('  |  '), left, 42, { width });

    const tableHeaderY = 58;
    doc
      .rect(left, tableHeaderY, width, 18)
      .fillColor('#f1f5f9')
      .fill();
    doc
      .moveTo(left, tableHeaderY)
      .lineTo(right, tableHeaderY)
      .moveTo(left, tableHeaderY + 18)
      .lineTo(right, tableHeaderY + 18)
      .lineWidth(0.5)
      .strokeColor('#cbd5e1')
      .stroke();

    doc.font(fonts.bold).fontSize(7.8).fillColor('#0f172a');
    doc
      .text('Sr.', left + 4, tableHeaderY + 5, { width: 26 })
      .text('Code', left + 34, tableHeaderY + 5, { width: 62 })
      .text('Employee Name', left + 100, tableHeaderY + 5, { width: 180 })
      .text('Salary (INR)', left + 285, tableHeaderY + 5, {
        width: 72,
        align: 'right',
      })
      .text('PT (INR)', left + 362, tableHeaderY + 5, {
        width: 60,
        align: 'right',
      })
      .text('Remark', left + 430, tableHeaderY + 5, { width: width - 434 });

    return tableHeaderY + 22;
  };

  let pageNumber = 1;
  let y = drawAnnexureHeader(pageNumber);
  const bottomLimit = doc.page.height - 54;

  input.employees.forEach((emp, idx) => {
    if (y > bottomLimit) {
      pageNumber += 1;
      y = drawAnnexureHeader(pageNumber);
    }
    doc.font(fonts.regular).fontSize(7.8).fillColor('#0f172a');
    doc
      .text(String(idx + 1), left + 4, y + 2, { width: 26 })
      .text(emp.empCode ?? '-', left + 34, y + 2, { width: 62, ellipsis: true })
      .text(emp.employeeName, left + 100, y + 2, {
        width: 180,
        ellipsis: true,
      })
      .text(emp.salary != null ? String(emp.salary) : '-', left + 285, y + 2, {
        width: 72,
        align: 'right',
      })
      .font(fonts.bold)
      .text(String(emp.ptAmount), left + 362, y + 2, {
        width: 60,
        align: 'right',
      })
      .font(fonts.regular)
      .fillColor('#475569')
      .text(emp.remark || (emp.ptAmount === 0 ? 'Exempt' : 'Applicable'), left + 430, y + 2, {
        width: width - 434,
        ellipsis: true,
      });

    doc
      .moveTo(left, y + 15)
      .lineTo(right, y + 15)
      .lineWidth(0.35)
      .strokeColor('#e2e8f0')
      .stroke();
    y += 17;
  });

  if (y + 34 > doc.page.height - 26) {
    pageNumber += 1;
    y = drawAnnexureHeader(pageNumber);
  }

  y += 4;
  doc
    .moveTo(left, y)
    .lineTo(right, y)
    .lineWidth(0.8)
    .strokeColor('#0f172a')
    .stroke();
  doc
    .font(fonts.bold)
    .fontSize(8.2)
    .fillColor('#0f172a')
    .text(
      `Consolidated Total (${input.totalEmployees} employees, ${input.applicableEmployees} liable)`,
      left + 4,
      y + 6,
      { width: 345 },
    )
    .text(`INR ${input.totalPtAmount}`, left + 352, y + 6, {
      width: 70,
      align: 'right',
    });

  const feeTotal =
    (input.lateFee ?? 0) + (input.interest ?? 0) - (input.adjustments ?? 0);
  if (feeTotal !== 0 || input.totalAmountPaid !== input.totalPtAmount) {
    doc
      .font(fonts.regular)
      .fontSize(7.5)
      .fillColor('#334155')
      .text(
        `Late Fee: INR ${input.lateFee ?? 0} | Interest: INR ${input.interest ?? 0} | Adjustments: INR ${input.adjustments ?? 0} | Final Amount Paid: INR ${input.totalAmountPaid}`,
        left + 4,
        y + 20,
        { width },
      );
  }
}
