import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

export type PtPaymentMode = 'UPI' | 'CARD' | 'NET_BANKING';
export type PtPaymentOutcome = 'SUCCESS' | 'FAILED';

export interface PtGatewayOrder {
  transactionId: string;
  status: 'PENDING';
}

export interface PtGatewayResult {
  transactionId: string;
  status: PtPaymentOutcome;
}

export interface PtPaymentGateway {
  createOrder(input: {
    amount: number;
    paymentMode: PtPaymentMode;
  }): Promise<PtGatewayOrder>;
  confirm(transactionId: string): Promise<PtGatewayResult>;
  fail(transactionId: string): Promise<PtGatewayResult>;
}

@Injectable()
export class SimulatedPtPaymentGateway implements PtPaymentGateway {
  async createOrder(_input: {
    amount: number;
    paymentMode: PtPaymentMode;
  }): Promise<PtGatewayOrder> {
    return {
      transactionId: `SIM-PT-${randomUUID()}`,
      status: 'PENDING',
    };
  }

  async confirm(transactionId: string): Promise<PtGatewayResult> {
    return { transactionId, status: 'SUCCESS' };
  }

  async fail(transactionId: string): Promise<PtGatewayResult> {
    return { transactionId, status: 'FAILED' };
  }
}
