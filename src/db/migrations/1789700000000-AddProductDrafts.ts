import { MigrationInterface, QueryRunner } from 'typeorm';

// feature/product-drafts — reusable descriptions of things production makes that
// are not in the catalog (usually a product with a slightly different calibre or
// length).
//
// A production line points to EXACTLY ONE of a catalog product or a draft. The
// service validates it with a readable message; the CHECK below is the backstop
// for anything that writes to the table without going through the service.
//
// product_drafts.product_id is the "counts as" link: the catalog product whose
// stock this draft's kilos belong to. NULL means the draft is something new that
// cannot be sold until it is promoted.
//
// TEST-DB SAFETY: pure DDL, no rows read or written. The CHECK validates existing
// rows, and every line in the snapshot taken on 2026-09-30 (140,649, soft-deleted
// ones included) has a product_id.
export class AddProductDrafts1789700000000 implements MigrationInterface {
    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
      CREATE TABLE \`product_drafts\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`active\` int NOT NULL DEFAULT 1,
        \`description\` varchar(255) NOT NULL,
        \`width\` double(8, 2) NOT NULL,
        \`length\` double(8, 2) NOT NULL,
        \`calibre\` double(8, 2) NOT NULL,
        \`discontinued\` tinyint(1) NOT NULL DEFAULT 0,
        \`order_production_type_id\` int unsigned NOT NULL,
        \`product_id\` int unsigned NULL,
        \`created_at\` datetime NULL,
        \`updated_at\` datetime NULL,
        \`created_by_id\` int unsigned NULL,
        \`updated_by_id\` int unsigned NULL,
        PRIMARY KEY (\`id\`),
        KEY \`product_drafts_order_production_type_id_foreign\` (\`order_production_type_id\`),
        KEY \`product_drafts_product_id_foreign\` (\`product_id\`),
        KEY \`product_drafts_created_by_id_foreign\` (\`created_by_id\`),
        KEY \`product_drafts_updated_by_id_foreign\` (\`updated_by_id\`),
        CONSTRAINT \`product_drafts_order_production_type_id_foreign\` FOREIGN KEY (\`order_production_type_id\`) REFERENCES \`order_production_type\` (\`id\`),
        CONSTRAINT \`product_drafts_product_id_foreign\` FOREIGN KEY (\`product_id\`) REFERENCES \`products\` (\`id\`),
        CONSTRAINT \`product_drafts_created_by_id_foreign\` FOREIGN KEY (\`created_by_id\`) REFERENCES \`users\` (\`id\`),
        CONSTRAINT \`product_drafts_updated_by_id_foreign\` FOREIGN KEY (\`updated_by_id\`) REFERENCES \`users\` (\`id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;
    `);

        await queryRunner.query(`
      ALTER TABLE \`order_production_products\`
        ADD COLUMN \`product_draft_id\` int unsigned NULL,
        ADD KEY \`order_production_products_product_draft_id_foreign\` (\`product_draft_id\`),
        ADD CONSTRAINT \`order_production_products_product_draft_id_foreign\`
          FOREIGN KEY (\`product_draft_id\`) REFERENCES \`product_drafts\` (\`id\`);
    `);

        await queryRunner.query(`
      ALTER TABLE \`order_production_products\`
        ADD CONSTRAINT \`order_production_products_product_or_draft\`
          CHECK ((\`product_id\` IS NULL) <> (\`product_draft_id\` IS NULL));
    `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
      ALTER TABLE \`order_production_products\`
        DROP CHECK \`order_production_products_product_or_draft\`,
        DROP FOREIGN KEY \`order_production_products_product_draft_id_foreign\`,
        DROP KEY \`order_production_products_product_draft_id_foreign\`,
        DROP COLUMN \`product_draft_id\`;
    `);
        await queryRunner.query('DROP TABLE `product_drafts`;');
    }
}
