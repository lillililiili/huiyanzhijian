import { createHmac, randomUUID } from 'node:crypto';

export interface MesConfig {
  endpointUrl: string;
  apiToken: string;
  secretKey: string;
  timeoutMs?: number;
}

export interface MesInspectionPayload {
  delivery_id: string;
  send_time: string;
  factory_code: string;
  work_order_code: string;
  spool_code: string;
  specification_code: string;
  product_name?: string;
  inspection_scope: {
    total_length_m: number;
    effective_coverage_m: number;
    start_time?: string;
    end_time?: string;
  };
  overall_verdict: 'PASS' | 'FAIL';
  metric_results: Array<{
    metric_code: 'SHIELD_OVERLAP_RATE' | 'WIRE_GAP' | 'OVALITY';
    metric_name?: string;
    unit: string;
    sample_count: number;
    failed_count: number;
    rule_expression?: string;
    mean_value: number | null;
    min_value: number | null;
    max_value: number | null;
    verdict: 'PASS' | 'FAIL' | 'NOT_EVALUATED';
  }>;
  inspector?: {
    operator_name?: string;
    operator_id?: string;
  };
}

export interface MesDeliveryResult {
  success: boolean;
  httpStatus?: number;
  rejected?: boolean;
  ackCode?: string;
  errorCode?: string;
  errorMessage?: string;
  durationMs: number;
}

/**
 * M07 客户 MES 出站投递客户端
 */
export class MesClient {
  constructor(private readonly config: MesConfig) {}

  /**
   * 生成报文防篡改 HMAC-SHA256 签名
   */
  generateSignature(rawBody: string): string {
    return createHmac('sha256', this.config.secretKey).update(rawBody).digest('hex');
  }

  /**
   * 向客户 MES 系统发送质检完工数据包
   */
  async deliverReport(
    payload: MesInspectionPayload,
    idempotencyKey: string = payload.delivery_id || randomUUID(),
    fetchFn: typeof fetch = fetch
  ): Promise<MesDeliveryResult> {
    const rawBody = JSON.stringify(payload);
    const signature = this.generateSignature(rawBody);
    const startTime = Date.now();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${this.config.apiToken}`,
      'X-Idempotency-Key': idempotencyKey,
      'X-Signature': signature,
    };

    try {
      const response = await fetchFn(this.config.endpointUrl, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(this.config.timeoutMs || 5000),
      });

      const text = await response.text();
      const durationMs = Date.now() - startTime;
      const httpStatus = response.status;
      let body: any;
      try { body = JSON.parse(text); } catch { /* Transport success alone cannot confirm receipt. */ }

      // The receiver may reply directly or through our API's {code: "OK", data: ...} envelope.
      const layers = [body, body?.data, body?.data?.data].filter(x => x && typeof x === 'object' && !Array.isArray(x));
      const receipt = layers.at(-1);
      const explicitError = layers.find(x => x.error_code || x.success === false ||
        (x.code !== undefined && x.code !== 0 && x.code !== 'OK') ||
        ['REJECTED', 'FAILED', 'DENIED'].includes(x.status));
      const rejected = (httpStatus >= 400 && httpStatus < 500 && ![408, 425, 429].includes(httpStatus))
        || (response.ok && !!explicitError);
      const ack = receipt?.ack_code;
      if (httpStatus === 200 && !explicitError && typeof ack === 'string' && ack.trim() &&
          ['ACCEPTED', 'RECEIVED'].includes(receipt.status) &&
          layers.every(x => (x.delivery_id === undefined || x.delivery_id === payload.delivery_id) &&
            (x.status === undefined || ['ACCEPTED', 'RECEIVED'].includes(x.status)))) {
        return {success: true, httpStatus, ackCode: ack, durationMs};
      }

      const errorCode = rejected
        ? (typeof explicitError?.error_code === 'string' ? explicitError.error_code : 'MES_REJECTED')
        : response.ok ? 'MES_ACK_UNCONFIRMED' : 'HTTP_ERROR';
      const detail = explicitError?.message ?? receipt?.message ?? body?.message;
      return {
        success: false, httpStatus, rejected, errorCode,
        errorMessage: typeof detail === 'string' ? detail.slice(0, 200) : errorCode,
        durationMs,
      };
    } catch (err: any) {
      return {
        success: false,
        errorCode: err.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR',
        errorMessage: err.message,
        durationMs: Date.now() - startTime,
      };
    }
  }
}
