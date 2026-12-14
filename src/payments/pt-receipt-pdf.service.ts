import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import type { PtPaymentReceiptData } from './pt-payment-persistence.service.js';
import {
  amountInEnglishWords,
  formatPeriodMonthYearUpper,
  formatReceiptDateDDMMYYYY,
  registerReceiptFonts,
} from './pt-form4-receipt.util.js';

@Injectable()
export class PtReceiptPdfService {
  async render(data: PtPaymentReceiptData): Promise<Buffer> {
    const document = new PDFDocument({
      size: 'A5',
      layout: 'landscape',
      margin: 28,
      info: {
        Title: `PT Receipt ${data.payment.receiptNumber ?? data.payment.id}`,
        Author: 'Gujarat GIDC Professional Tax Portal',
      },
    });

    const chunks: Buffer[] = [];
    const bufferPromise = new Promise<Buffer>((resolve, reject) => {
      document.on('data', (chunk: Buffer) => chunks.push(chunk));
      document.on('end', () => resolve(Buffer.concat(chunks)));
      document.on('error', (error: Error) => reject(error));
    });

    const fonts = registerReceiptFonts(document);
    const left = 34;
    const right = document.page.width - 34;
    const width = right - left;

    const unitTitle = (
      data.statement.projectName?.trim() || data.statement.unitName
    ).toUpperCase();
    const addressLine = (
      data.unitAddress?.trim() ||
      data.statement.projectName?.trim() ||
      'GIDC INDUSTRIAL ESTATE, GUJARAT'
    ).toUpperCase();
    const dateShort = formatReceiptDateDDMMYYYY(
      data.payment.confirmedAt ?? data.payment.createdAt,
    );
    const particulars = `${formatPeriodMonthYearUpper(data.statement.period)} ${data.statement.unitName.toUpperCase()} PROFESSIONAL TAX RECEIVE`;
    const auditLine = `Employees: ${data.payment.employeeCount} · Mode: ${data.payment.paymentMode} · Ref: ${data.payment.transactionId}`;

    // Outer subtle slip border
    document
      .rect(left - 10, 22, width + 20, document.page.height - 44)
      .lineWidth(0.6)
      .strokeColor('#cbd5e1')
      .stroke();

    // Top header matching Form-4 Gujarati layout
    document
      .fillColor('#0f172a')
      .font(fonts.bold)
      .fontSize(12)
      .text(unitTitle, left, 32, { width: width - 48, align: 'center' });
    document
      .font(fonts.regular)
      .fontSize(8.5)
      .fillColor('#334155')
      .text(fonts.hasGujarati ? 'અન્ય' : 'OTHER', right - 44, 34, {
        width: 44,
        align: 'right',
      });

    document
      .font(fonts.bold)
      .fontSize(10.5)
      .fillColor('#0f172a')
      .text(fonts.hasGujarati ? 'પહોંચ' : 'OFFICIAL RECEIPT', left, 54);
    document
      .font(fonts.regular)
      .fontSize(8)
      .fillColor('#334155')
      .text(
        fonts.hasGujarati
          ? '(પંચાયત હિસાબનો નમુનો ક્રમાંક-૪)(તબદિલ ન કરી શકાય તેવી અસલ પહોંચ જુઓ નિયમ-૫)'
          : '(Panchayat Account Form No. 4 — Non-Transferable Original Receipt, Rule 5)',
        left,
        68,
        { width: width - 125 },
      );

    // Party details block (left) + circular blue official stamp (right)
    let y = 92;
    document.font(fonts.regular).fontSize(9).fillColor('#334155');
    document.text(fonts.hasGujarati ? 'શ્રી' : 'Shree', left, y, { width: 58 });
    document
      .font(fonts.bold)
      .fillColor('#0f172a')
      .text(`:   ${data.statement.unitName.toUpperCase()}`, left + 60, y, {
        width: width - 190,
      });

    y += 18;
    document.font(fonts.regular).fillColor('#334155');
    document.text(fonts.hasGujarati ? 'ખાતું' : 'Account', left, y, {
      width: 58,
    });
    document
      .fillColor('#0f172a')
      .text(
        fonts.hasGujarati ? ':   વ્યવસાય વેરો' : ':   Professional Tax',
        left + 60,
        y,
        { width: width - 190 },
      );

    y += 18;
    document.fillColor('#334155');
    document.text(fonts.hasGujarati ? 'સરનામું' : 'Address', left, y, {
      width: 58,
    });
    document
      .font(fonts.bold)
      .fillColor('#0f172a')
      .text(`:   ${addressLine}`, left + 60, y, {
        width: width - 190,
      });

    // Official circular blue seal on top-right
    const sealX = right - 64;
    const sealY = 104;
    document.save();
    document
      .circle(sealX, sealY, 38)
      .lineWidth(1.4)
      .strokeColor('#1e40af')
      .stroke();
    document
      .circle(sealX, sealY, 34)
      .lineWidth(0.5)
      .strokeColor('#1e40af')
      .stroke();
    document
      .fillColor('#1e40af')
      .font(fonts.bold)
      .fontSize(6.8)
      .text(
        fonts.hasGujarati ? 'GIDC ગુજરાત' : 'GUJARAT GIDC',
        sealX - 30,
        sealY - 19,
        { width: 60, align: 'center' },
      )
      .text(
        fonts.hasGujarati ? 'વ્યવસાય વેરો' : 'PROFESSIONAL TAX',
        sealX - 30,
        sealY - 6,
        { width: 60, align: 'center' },
      )
      .fontSize(6)
      .text('VERIFIED PAID', sealX - 30, sealY + 7, {
        width: 60,
        align: 'center',
      });
    document.restore();

    // Divider above 4-column table
    y += 28;
    document
      .moveTo(left, y)
      .lineTo(right, y)
      .lineWidth(0.8)
      .strokeColor('#94a3b8')
      .stroke();

    // 4-Column Form-4 Receipt Table
    const col1 = left;
    const col2 = left + 125;
    const col3 = left + 210;
    const col4 = right - 75;
    y += 8;
    document.font(fonts.bold).fontSize(9).fillColor('#0f172a');
    document
      .text(fonts.hasGujarati ? 'પહોંચ નં.' : 'Receipt No.', col1, y, {
        width: 120,
      })
      .text(fonts.hasGujarati ? 'પહોંચ તારીખ' : 'Receipt Date', col2, y, {
        width: 80,
      })
      .text(fonts.hasGujarati ? 'વિગત' : 'Particulars', col3, y, {
        width: col4 - col3 - 10,
        align: 'center',
      })
      .text(fonts.hasGujarati ? 'રકમ' : 'Amount', col4, y, {
        width: 75,
        align: 'right',
      });

    y += 20;
    document
      .font(fonts.bold)
      .fontSize(8.8)
      .fillColor('#0f172a')
      .text(data.payment.receiptNumber ?? data.payment.id, col1, y, { width: 120 })
      .font(fonts.regular)
      .text(dateShort, col2, y, { width: 80 })
      .text(particulars, col3, y, {
        width: col4 - col3 - 10,
        align: 'center',
      })
      .font(fonts.bold)
      .text(String(data.payment.amount), col4, y, {
        width: 75,
        align: 'right',
      });

    document
      .font(fonts.regular)
      .fontSize(7)
      .fillColor('#475569')
      .text(auditLine, col3, y + 26, {
        width: col4 - col3 - 10,
        align: 'center',
      });

    // Bottom horizontal divider
    y += 58;
    document
      .moveTo(left, y)
      .lineTo(right, y)
      .lineWidth(0.8)
      .strokeColor('#94a3b8')
      .stroke();

    // Footer: Words, Cheque/Bank/Txn info, and Right-hand Signatory
    y += 12;
    document.font(fonts.regular).fontSize(8.5).fillColor('#0f172a');
    document.text(
      `${fonts.hasGujarati ? 'કુલ રૂપિયા શબ્દોમાં' : 'Total in Words'}   :   ${amountInEnglishWords(data.payment.amount)}`,
      left,
      y,
      { width: width - 165 },
    );

    y += 20;
    document.fontSize(8).fillColor('#334155');
    document.text(
      fonts.hasGujarati
        ? 'ચેકથી મળેલ નાણાં વસુલાત ને આધીન છે'
        : 'Subject to realisation of online/bank instrument',
      left,
      y,
      { width: 185 },
    );
    document.text(
      `${fonts.hasGujarati ? 'બેંકનું નામ/ શાખા' : 'Mode / Bank'}  :  ${data.payment.paymentMode}`,
      left + 195,
      y,
      { width: width - 360 },
    );
    document.text(
      `${fonts.hasGujarati ? 'ચેક નંબર/ તારીખ' : 'Txn ID / Date'}  :  ${data.payment.transactionId} / ${dateShort}`,
      left + 195,
      y + 15,
      { width: width - 360 },
    );

    // Authorized signature block bottom-right
    document
      .font('Helvetica-Oblique')
      .fontSize(11)
      .fillColor('#1e3a8a')
      .text('Authorised Officer', right - 155, y - 6, {
        width: 155,
        align: 'center',
      });
    document
      .font(fonts.bold)
      .fontSize(8.5)
      .fillColor('#0f172a')
      .text(
        fonts.hasGujarati
          ? 'તલાટી-સહમંત્રી / અધિકૃત અધિકારી'
          : 'Authorised Signatory',
        right - 165,
        y + 12,
        { width: 165, align: 'center' },
      )
      .font(fonts.regular)
      .fontSize(8)
      .text(`${data.statement.unitName} · GIDC`, right - 165, y + 25, {
        width: 165,
        align: 'center',
      });

    document.end();
    return bufferPromise;
  }
}
