import { Module } from '@nestjs/common';
import { ProductDraftsModule } from '../product-drafts/product-drafts.module';
import { OrderProductionsResolver } from './order-productions.resolver';
import { OrderProductionsService } from './order-productions.service';

@Module({
    imports: [ProductDraftsModule],
    providers: [
        OrderProductionsResolver,
        OrderProductionsService,
    ],
})
export class OrderProductionsModule {}
