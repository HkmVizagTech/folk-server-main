-- 008: who paid and how, for matching a payment to a PhonePe / bank statement line.
--   payments  + vpa (payer UPI id), utr (bank reference / RRN), bank (net banking bank). Written by the server from Razorpay.

ALTER TABLE "payments" ADD COLUMN "vpa" text;
ALTER TABLE "payments" ADD COLUMN "utr" text;
ALTER TABLE "payments" ADD COLUMN "bank" text;
COMMENT ON COLUMN "payments"."vpa" IS 'document field "vpa"';
COMMENT ON COLUMN "payments"."utr" IS 'document field "utr"';
COMMENT ON COLUMN "payments"."bank" IS 'document field "bank"';
