ALTER TABLE delivery_due_lines ADD COLUMN lot_no TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_delivery_due_lines_lot_no ON delivery_due_lines(lot_no);
