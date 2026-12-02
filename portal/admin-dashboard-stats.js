/**
 * Aggregate stats for admin dashboard (bookings, enquiries, payments, Zoho).
 */
const { portalDb } = require('../db/portal-database');
const { balanceDueCalendarFields } = require('./customer-payment-schedule');

function countBookingFinancials() {
    const rows = portalDb.listBookingsAdmin({ limit: 500, offset: 0 });
    let balance_outstanding = 0;
    let balance_due_calendar = 0;
    let deposit_unpaid = 0;
    let zoho_invoices_missing = 0;
    const open = rows.filter((b) => {
        if (!b || b.status === 'cancelled') return false;
        const completed = b.completed_at != null && String(b.completed_at).trim();
        return !completed;
    });

    open.forEach((b) => {
        const settlement = portalDb.bookingSettlementSnapshot(b);
        const cal = balanceDueCalendarFields(b, settlement);

        const depositAmount =
            b.deposit_amount != null && Number.isFinite(Number(b.deposit_amount))
                ? Number(b.deposit_amount)
                : 0;
        const depositPaid = b.deposit_paid === 1 || b.deposit_paid === true;

        if (depositAmount > 0.005 && !depositPaid && b.status !== 'cancelled') {
            deposit_unpaid += 1;
        }

        if (
            b.status === 'confirmed' &&
            settlement.balance_remaining != null &&
            Number(settlement.balance_remaining) > 0.01
        ) {
            balance_outstanding += 1;
        }

        if (cal.show_balance_due_on_calendar) {
            balance_due_calendar += 1;
        }

        const needsDepositInv =
            depositAmount > 0.005 &&
            !depositPaid &&
            !portalDb.getBookingZohoInvoiceId(b, 'deposit');
        const needsBalanceInv =
            settlement.balance_remaining != null &&
            Number(settlement.balance_remaining) > 0.01 &&
            !portalDb.getBookingZohoInvoiceId(b, 'balance') &&
            !portalDb.getBookingZohoInvoiceId(b, 'full');
        if (needsDepositInv || needsBalanceInv) {
            zoho_invoices_missing += 1;
        }
    });

    return {
        balance_outstanding,
        balance_due_calendar,
        deposit_unpaid,
        zoho_invoices_missing,
    };
}

function getAdminDashboardStats() {
    const enquiries = portalDb.getEnquiryChannelStats();
    const bookings = portalDb.getAdminDashboardBookingCounts();
    const financials = countBookingFinancials();
    const payments_pending = portalDb.countBookingPaymentsPending();
    const estimates_pending = portalDb.listBookingsPendingZohoEstimate().length;
    const customers_active = portalDb.countActiveCustomers();

    return {
        generated_at: new Date().toISOString(),
        enquiries: {
            new_total: enquiries.new != null ? enquiries.new : 0,
            total: enquiries.total != null ? enquiries.total : 0,
            events_new: enquiries.events && enquiries.events.new != null ? enquiries.events.new : 0,
            inflatables_new:
                enquiries.inflatables && enquiries.inflatables.new != null
                    ? enquiries.inflatables.new
                    : 0,
        },
        bookings: {
            confirmed_active: Number(bookings.confirmed_active) || 0,
            pending: Number(bookings.pending_bookings) || 0,
            completed_total: Number(bookings.completed_total) || 0,
            completed_last_30_days: Number(bookings.completed_last_30_days) || 0,
            cancelled_total: Number(bookings.cancelled_total) || 0,
            events_next_7_days: Number(bookings.events_next_7_days) || 0,
            events_next_30_days: Number(bookings.events_next_30_days) || 0,
        },
        payments: {
            stripe_pending: payments_pending,
            deposit_unpaid: financials.deposit_unpaid,
            balance_outstanding: financials.balance_outstanding,
            balance_due_calendar: financials.balance_due_calendar,
        },
        zoho: {
            invoices_to_create: financials.zoho_invoices_missing,
            estimates_pending,
        },
        customers: {
            active: customers_active,
        },
    };
}

module.exports = {
    getAdminDashboardStats,
};