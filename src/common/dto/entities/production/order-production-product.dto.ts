import { Field, Float, InputType, Int, ObjectType } from '@nestjs/graphql';
import { ProductDraftInlineInput } from './product-draft.dto';

@ObjectType({ isAbstract: true })
@InputType({ isAbstract: true })
export class OrderProductionProductBase {
    @Field(() => Float, { nullable: false })
    groups: number;

    @Field(() => Float, { nullable: false })
    kilos: number;

    @Field(() => Float, { nullable: false })
    group_weight: number;

    // A line points to exactly one of product_id and product_draft_id.
    @Field(() => Int, { nullable: true })
    product_id: number | null;

    @Field(() => Int, { nullable: true })
    product_draft_id?: number | null;

    @Field(() => Int, { nullable: false })
    machine_id: number | null;

    @Field(() => Float, { nullable: true })
    hours: number | null;
}

@InputType('OrderProductionProductInput')
export class OrderProductionProductInput extends OrderProductionProductBase {
    @Field(() => Int, { nullable: true })
    id?: number | null;

    // A new draft, created together with the run. Takes the place of both ids.
    @Field(() => ProductDraftInlineInput, { nullable: true })
    product_draft?: ProductDraftInlineInput | null;
}

@ObjectType('OrderProductionProduct')
export class OrderProductionProduct extends OrderProductionProductBase {
    @Field({ nullable: false })
    id: number;

    @Field(() => Int, { nullable: true })
    order_production_id: number | null;
}
