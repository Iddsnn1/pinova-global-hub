export type ProductReviewStatus = 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';

export function pendingProductModeration(stock: number) {
  return {
    isActive: false,
    moderationStatus: 'PENDING_REVIEW' as const,
    availabilityStatus: stock > 0 ? 'in_stock' as const : 'out_of_stock' as const
  };
}

export function reviewedProductModeration(stock: number, status: ProductReviewStatus) {
  return {
    moderationStatus: status,
    isActive: status === 'APPROVED' && stock > 0,
    availabilityStatus: stock > 0 ? 'in_stock' as const : 'out_of_stock' as const
  };
}

export function isProductPubliclyVisible(product: {
  isDeleted?: boolean;
  isActive?: boolean;
  moderationStatus?: string | null;
}): boolean {
  return product.isDeleted !== true &&
    product.isActive === true &&
    String(product.moderationStatus || 'PENDING_REVIEW').toUpperCase() === 'APPROVED';
}
