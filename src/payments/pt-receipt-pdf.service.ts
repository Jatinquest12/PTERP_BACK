import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import type { PtPaymentReceiptData } from './pt-payment-persistence.service.js';
import { renderForm4ReceiptWithAnnexure } from './pt-form4-receipt.util.js';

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

    const headerTitle = (
      data.statement.projectName?.trim() || data.statement.unitName
    ).toUpperCase();
    const addressLine = (
      data.unitAddress?.trim() ||
      data.statement.projectName?.trim() ||
      'GIDC INDUSTRIAL ESTATE, GUJARAT'
    ).toUpperCase();

    renderForm4ReceiptWithAnnexure(document, {
      receiptNumber: data.payment.receiptNumber ?? data.payment.id,
      receiptDateIso: data.payment.confirmedAt ?? data.payment.createdAt,
      period: data.statement.period,
      headerLocation: headerTitle,
      unitName: data.statement.unitName,
      unitAddress: addressLine,
      sealTitle: data.statement.projectName?.trim() || 'GIDC ગુજરાત',
      paymentMode: data.payment.paymentMode,
      transactionId: data.payment.transactionId,
      submissionNo: data.statement.id,
      signatoryName: 'Authorised Officer',
      signatoryOffice: `${data.statement.unitName}`,
      signatoryDistrict: 'GIDC, ગુજરાત.',
      totalEmployees: data.payment.employeeCount,
      applicableEmployees: data.employees.filter((e) => e.ptAmount > 0).length,
      totalPtAmount: data.payment.amount,
      totalAmountPaid: data.payment.amount,
      employees: data.employees.map((e) => ({
        empCode: `L-${e.lineNumber}`,
        employeeName: e.employeeName,
        ptAmount: e.ptAmount,
        remark: e.status,
      })),
    });

    document.end();
    return bufferPromise;
  }
}
