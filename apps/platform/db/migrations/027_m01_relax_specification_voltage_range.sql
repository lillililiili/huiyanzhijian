ALTER TABLE m01.product_specification
  DROP CONSTRAINT IF EXISTS product_specification_voltage_kv_check;

ALTER TABLE m01.product_specification
  ADD CONSTRAINT product_specification_voltage_kv_check
  CHECK (voltage_kv > 0 AND voltage_kv <= 1000);
