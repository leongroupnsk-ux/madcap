-- Магазин ЮKassa, которому ушли деньги за отправление: возврат списывается с него же, даже если поставщик сменил реквизиты
ALTER TABLE "shipments" ADD COLUMN "payoutAccountId" TEXT;
