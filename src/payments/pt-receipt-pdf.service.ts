import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import type { PtPaymentReceiptData } from './pt-payment-persistence.service.js';

@Injectable()
export class PtReceiptPdfService {
  async render(data: PtPaymentReceiptData): Promise<Buffer> {
    const document = new PDFDocument({
      size: 'A4',
      margins: { top: 48, right: 48, bottom: 52, left: 48 },
      info: {
        Title: `Professional Tax Receipt ${data.payment.receiptNumber}`,
        Author: 'Gujarat Professional Tax Portal',
      },
    });
    const chunks: Buffer[] = [];

    return new Promise((resolve, reject) => {
      document.on('data', (chunk: Buffer | string) =>
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      document.on('end', () => resolve(Buffer.concat(chunks)));
      document.on('error', reject);

      const left = 48;
      const right = document.page.width - 48;
      const contentWidth = right - left;
      const paymentDate = new Date(
        data.payment.confirmedAt ?? data.payment.createdAt,
      ).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

      document
        .fillColor('#122033')
        .font('Helvetica-Bold')
        .fontSize(17)
        .text('GUJARAT PROFESSIONAL TAX PORTAL', left, 48, {
          width: contentWidth,
          align: 'center',
        });
      document
        .font('Helvetica')
        .fontSize(9)
        .fillColor('#52657b')
        .text('Professional Tax Payment Receipt', left, 74, {
          width: contentWidth,
          align: 'center',
        });
      document
        .rect(left, 94, contentWidth, 24)
        .fill('#fff2d6');
      document
        .fillColor('#8a4b08')
        .font('Helvetica-Bold')
        .fontSize(9)
        .text('SIMULATED PAYMENT — NO FUNDS TRANSFERRED', left, 102, {
          width: contentWidth,
          align: 'center',
        });

      let y = 145;
      document
        .fillColor('#122033')
        .font('Helvetica-Bold')
        .fontSize(13)
        .text(data.statement.unitName, left, y, { width: contentWidth });
      y += 26;
      document
        .font('Helvetica')
        .fontSize(9)
        .fillColor('#52657b')
        .text(`PT period: ${data.statement.period}`, left, y);
      document.text(`Receipt No: ${data.payment.receiptNumber}`, left + 270, y);
      y += 17;
      document.text(`Payment date: ${paymentDate}`, left, y);
      document.text(`Payment mode: ${data.payment.paymentMode}`, left + 270, y);
      y += 17;
      document.text(`Transaction ID: ${data.payment.transactionId}`, left, y, {
        width: contentWidth,
      });

      y += 32;
      document
        .moveTo(left, y)
        .lineTo(right, y)
        .strokeColor('#cbd5e1')
        .stroke();
      y += 14;
      document
        .fillColor('#122033')
        .font('Helvetica-Bold')
        .fontSize(9)
        .text('Employee', left + 4, y, { width: contentWidth - 110 })
        .text('Professional tax', right - 104, y, {
          width: 100,
          align: 'right',
        });
      y += 16;
      document
        .moveTo(left, y)
        .lineTo(right, y)
        .strokeColor('#cbd5e1')
        .stroke();
      y += 7;

      for (const employee of data.employees) {
        if (y > document.page.height - 90) {
          document.addPage();
          y = 52;
          document
            .fillColor('#122033')
            .font('Helvetica-Bold')
            .fontSize(9)
            .text('Employee', left + 4, y, { width: contentWidth - 110 })
            .text('Professional tax', right - 104, y, {
              width: 100,
              align: 'right',
            });
          y += 18;
        }
        document
          .font('Helvetica')
          .fontSize(9)
          .fillColor('#26384d')
          .text(employee.employeeName, left + 4, y, {
            width: contentWidth - 110,
          })
          .text(`Rs. ${employee.ptAmount.toFixed(2)}`, right - 104, y, {
            width: 100,
            align: 'right',
          });
        y += 17;
      }

      y += 6;
      document
        .moveTo(left, y)
        .lineTo(right, y)
        .strokeColor('#122033')
        .lineWidth(1.2)
        .stroke();
      y += 13;
      document
        .fillColor('#122033')
        .font('Helvetica-Bold')
        .fontSize(11)
        .text(`Total paid (${data.payment.employeeCount} employee(s))`, left + 4, y)
        .text(`Rs. ${data.payment.amount.toFixed(2)}`, right - 142, y, {
          width: 138,
          align: 'right',
        });
      y += 42;
      document
        .font('Helvetica')
        .fontSize(8)
        .fillColor('#64748b')
        .text(
          'This document records a simulated transaction for demonstration only. It is not proof of remittance to a government treasury.',
          left,
          y,
          { width: contentWidth, align: 'center' },
        );
      document.end();
    });
  }
}
