const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function isSubscriptionExpired(tenant) {
    if (!tenant) return false;

    if (tenant.status === 'EXPIRED') return true;

    if (tenant.subscription_end_at) {
        return new Date(tenant.subscription_end_at) < new Date();
    }

    if (tenant.trial_end_at) {
        return new Date(tenant.trial_end_at) < new Date();
    }

    return false;
}

export function getSubscriptionEndDate(tenant) {
    if (!tenant) return null;

    const rawEnd = tenant.subscription_end_at || tenant.trial_end_at;
    if (!rawEnd) return null;

    const endDate = new Date(rawEnd);
    return Number.isNaN(endDate.getTime()) ? null : endDate;
}

// True only after the plan has been expired for more than `days` (48 hours when days is 2).
export function isSubscriptionExpiredMoreThanDays(tenant, days = 2) {
    const endDate = getSubscriptionEndDate(tenant);
    if (!endDate) return false;

    return Date.now() - endDate.getTime() > days * MS_PER_DAY;
}
