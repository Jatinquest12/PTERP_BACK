import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';
import {
  amountInGujaratiWords,
  renderForm4ReceiptWithAnnexure,
} from './pt-form4-receipt.util.js';

describe('pt-form4-receipt util', () => {
  it('converts common amounts to Gujarati words accurately', () => {
    expect(amountInGujaratiWords(0)).toBe('શૂન્ય રૂપિયા પુરા');
    expect(amountInGujaratiWords(200)).toBe('બસો રૂપિયા પુરા');
    expect(amountInGujaratiWords(4400)).toBe('ચાર હજાર ચારસો રૂપિયા પુરા');
    expect(amountInGujaratiWords(18400)).toBe('અઢાર હજાર ચારસો રૂપિયા પુરા');
  });

  it('renders Page 1 Form-4 slip and Page 2 Annexure when employees are present', async () => {
    const doc = new PDFDocument({ size: 'A5', layout: 'landscape', margin: 28 });
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    renderForm4ReceiptWithAnnexure(doc, {
      receiptNumber: 'RCPT-000798',
      receiptDateIso: '2026-10-14T10:00:00.000Z',
      period: '2026-09',
      headerLocation: 'GIDC RAPAR · KACHCHH',
      unitName: 'YADAV CONSTRUCTION',
      unitAddress: 'AT.MAUVANA TA.RAPAR DI.KUTCH',
      sealTitle: 'GIDC KACHCHH',
      paymentMode: 'GRAS_TREASURY',
      transactionId: 'TXN-4400',
      challanNumber: 'CH-798',
      submissionNo: 'SUB-798',
      signatoryName: 'Accounts Admin',
      signatoryOffice: 'GIDC Rapar Office',
      totalEmployees: 22,
      applicableEmployees: 22,
      totalPtAmount: 4400,
      totalAmountPaid: 4400,
      employees: Array.from({ length: 22 }, (_, i) => ({
        empCode: `EMP${String(i + 1).padStart(3, '0')}`,
        employeeName: `Worker ${i + 1}`,
        salary: 15000,
        ptAmount: 200,
      })),
    });
    doc.end();

    const pdf = await done;
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const pageMatches = pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? [];
    expect(pageMatches.length).toBeGreaterThanOrEqual(2);
  });
});
