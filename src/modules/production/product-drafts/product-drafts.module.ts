import { Module } from '@nestjs/common';
import { ProductsModule } from '../products/products.module';
import { ProductDraftsResolver } from './product-drafts.resolver';
import { ProductDraftsService } from './product-drafts.service';

@Module({
    imports: [ProductsModule],
    providers: [ProductDraftsResolver, ProductDraftsService],
    exports: [ProductDraftsService],
})
export class ProductDraftsModule {}
