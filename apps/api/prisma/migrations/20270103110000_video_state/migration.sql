-- Готовность видео товара. У прежних роликов остаётся NULL: их проверит и при необходимости преобразует фоновая задача
CREATE TYPE "VideoState" AS ENUM ('processing', 'ready', 'failed');
ALTER TABLE "product_media" ADD COLUMN "videoState" "VideoState";
