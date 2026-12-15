import { Field, Float, InputType, Int, ObjectType } from '@nestjs/graphql';

// A reusable description of something production makes that is not in the
// catalog. Only the numeric measurements are kept on purpose (2026-12-15): they
// are what tells two of them apart, and the name is whatever the person typed.
@ObjectType({ isAbstract: true })
@InputType({ isAbstract: true })
export class ProductDraftBase {
    @Field({ nullable: false })
    description: string;

    @Field(() => Float, { nullable: false })
    width: number;

    @Field(() => Float, { nullable: false })
    length: number;

    @Field(() => Float, { nullable: false })
    calibre: number;

    // "Counts as": the catalog product whose stock this draft's kilos belong
    // to. Null = something new, which adds to no product's inventory.
    @Field(() => Int, { nullable: true })
    product_id: number | null;
}

// A draft described inside a production line. It has no id and no production
// type: it is created in the same transaction as the run and takes its type.
@InputType('ProductDraftInlineInput')
export class ProductDraftInlineInput extends ProductDraftBase {
    // The person saw that another draft has these measurements and wants a
    // separate one anyway.
    @Field(() => Boolean, { nullable: true })
    allow_duplicate?: boolean | null;
}

// Editing an existing draft. `id` is required: drafts are only ever born inside
// a production run.
@InputType('ProductDraftUpdateInput')
export class ProductDraftUpdateInput extends ProductDraftBase {
    @Field(() => Int, { nullable: false })
    id: number;

    @Field(() => Boolean, { nullable: false })
    discontinued: boolean;

    @Field(() => Boolean, { nullable: true })
    allow_duplicate?: boolean | null;
}

@ObjectType('ProductDraftUsage')
export class ProductDraftUsage {
    @Field(() => Int, { nullable: false })
    product_draft_id: number;

    @Field(() => Int, { nullable: false })
    runs: number;

    @Field(() => Float, { nullable: false })
    kilos: number;

    @Field(() => Date, { nullable: true })
    last_start_date: Date | null;

    // Made often enough lately to deserve a place in the catalog.
    @Field(() => Boolean, { nullable: false })
    suggest_promotion: boolean;
}

@ObjectType('ProductDraft')
export class ProductDraft extends ProductDraftBase {
    @Field(() => Int, { nullable: false })
    id: number;

    @Field(() => Int, { nullable: false })
    order_production_type_id: number;

    @Field(() => Boolean, { nullable: false })
    discontinued: boolean;

    @Field(() => Date, { nullable: true })
    created_at: Date | null;

    @Field(() => Date, { nullable: true })
    updated_at: Date | null;

    // Audit stamps — server-side only, never part of an input.
    @Field(() => Int, { nullable: true })
    created_by_id: number | null;

    @Field(() => Int, { nullable: true })
    updated_by_id: number | null;
}
