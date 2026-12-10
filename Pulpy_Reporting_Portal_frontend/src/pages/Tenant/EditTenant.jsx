import { useState, useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useToast } from '../../context/ToastContext';
import { adminSubscriptionAPI } from '../../services/api';
import { useTenantDetail, useUpdateTenant } from '../../hooks/queries/useTenantsQuery';
import { formatDateTimeInputIST, inputISTToISO } from '../../utils/dateTime';
import { SkeletonDetail } from '../../components/Skeleton/Skeleton';
import './Tenant.css';

function EditTenant() {
    const { id } = useParams();
    const navigate = useNavigate();
    const toast = useToast();
    const updateTenantMutation = useUpdateTenant();
    const [saving, setSaving] = useState(false);
    const { data: tenant, isLoading: loading } = useTenantDetail(id);

    const [formData, setFormData] = useState({
        name: '',
        status: 'TRIAL',
        publisher_login_enabled: true,
    });
    const [subscriptionForm, setSubscriptionForm] = useState({
        start_date: '',
        end_date: '',
        plan: 'basic',
        billing_email: '',
    });
    const [subscriptionSaving, setSubscriptionSaving] = useState(false);

    const [errors, setErrors] = useState({});

    useEffect(() => {
        if (!tenant) return;
        setFormData({
            name: tenant.name || '',
            status: (tenant.status || 'TRIAL').toUpperCase(),
            publisher_login_enabled: !(tenant.publisher_login_enabled === 0 || tenant.publisher_login_enabled === false),
        });
    }, [tenant]);

    useEffect(() => {
        if (!id) return;
        fetchSubscriptionStatus();
    }, [id]);

    const fetchSubscriptionStatus = async () => {
        try {
            const response = await adminSubscriptionAPI.getTenantStatus(id);
            if (response.success) {
                setSubscriptionForm({
                    start_date: formatDateTimeInputIST(response.data.tenant.subscription_start_at),
                    end_date: formatDateTimeInputIST(response.data.tenant.subscription_end_at),
                    plan: response.data.tenant.subscription_plan || 'basic',
                    billing_email: response.data.tenant.billing_email || '',
                });
            }
        } catch (error) {
            console.error('Fetch subscription status error:', error);
        }
    };

    const handleChange = (e) => {
        const { name, value } = e.target;
        setFormData(prev => ({ ...prev, [name]: value }));
        if (errors[name]) {
            setErrors(prev => ({ ...prev, [name]: '' }));
        }
    };

    const handleSubscriptionChange = (e) => {
        const { name, value } = e.target;
        setSubscriptionForm((prev) => ({ ...prev, [name]: value }));
    };

    const validate = () => {
        const newErrors = {};

        if (!formData.name || formData.name.trim() === '') {
            newErrors.name = 'Tenant name is required';
        }

        setErrors(newErrors);
        return Object.keys(newErrors).length === 0;
    };

    const handleSubmit = async (e) => {
        e.preventDefault();

        if (!validate()) return;

        setSaving(true);

        try {
            await updateTenantMutation.mutateAsync({
                id,
                data: {
                    name: formData.name.trim(),
                    status: formData.status,
                    publisher_login_enabled: formData.publisher_login_enabled,
                },
            });
            toast.success('Tenant updated successfully!');
            navigate('/tenant/manage');
        } catch (error) {
            console.error('Update tenant error:', error);
            toast.error(error.message || 'Failed to update tenant');
        } finally {
            setSaving(false);
        }
    };

    const handleSubscriptionSave = async () => {
        if (!subscriptionForm.end_date) {
            toast.error('Subscription end date is required');
            return;
        }

        setSubscriptionSaving(true);
        try {
            const endDateIso = inputISTToISO(subscriptionForm.end_date);
            if (!endDateIso) {
                toast.error('Invalid subscription end date');
                setSubscriptionSaving(false);
                return;
            }

            const payload = {
                end_date: endDateIso,
                plan: subscriptionForm.plan || 'basic',
                billing_email: subscriptionForm.billing_email || undefined,
            };

            if (subscriptionForm.start_date) {
                const startDateIso = inputISTToISO(subscriptionForm.start_date);
                if (!startDateIso) {
                    toast.error('Invalid subscription start date');
                    setSubscriptionSaving(false);
                    return;
                }
                payload.start_date = startDateIso;
            }

            const response = await adminSubscriptionAPI.activateSubscription(id, payload);
            if (response.success) {
                toast.success('Subscription updated successfully!');
            } else {
                toast.error(response.message || 'Failed to update subscription');
            }
        } catch (error) {
            console.error('Update subscription error:', error);
            toast.error(error.message || 'Failed to update subscription');
        } finally {
            setSubscriptionSaving(false);
        }
    };

    if (loading) {
        return (
            <div className="tenant-container">
                <SkeletonDetail sections={3} />
            </div>
        );
    }

    return (
        <div className="tenant-container">
            <div className="tenant-form">
                <h2>Edit Tenant</h2>
                <form onSubmit={handleSubmit}>
                    <div className="tenant-form-group">
                        <label>
                            Tenant Name <span className="required">*</span>
                        </label>
                        <input
                            type="text"
                            name="name"
                            value={formData.name}
                            onChange={handleChange}
                            placeholder="e.g., Acme Corporation"
                            disabled={saving}
                        />
                        {errors.name && <div className="error">{errors.name}</div>}
                    </div>

                    <div className="tenant-form-group">
                        <label>
                            Status <span className="required">*</span>
                        </label>
                        <select
                            name="status"
                            value={formData.status}
                            onChange={handleChange}
                            disabled={saving}
                        >
                            <option value="TRIAL">Trial</option>
                            <option value="ACTIVE">Active</option>
                            <option value="EXPIRED">Expired</option>
                            <option value="SUSPENDED">Suspended</option>
                        </select>
                        <div className="help-text">
                            Note: Subdomain slug cannot be changed after creation.
                        </div>
                    </div>

                    <div className="tenant-form-group">
                        <label className="tenant-check-row">
                            <input
                                type="checkbox"
                                name="publisher_login_enabled"
                                checked={formData.publisher_login_enabled}
                                onChange={(e) => setFormData((prev) => ({
                                    ...prev,
                                    publisher_login_enabled: e.target.checked,
                                }))}
                                disabled={saving}
                            />
                            <span className="tenant-check-copy">
                                <span>Allow publisher login</span>
                                <span className="help-text">
                                    When off, publishers cannot sign in on this tenant subdomain. Tenant admin login stays available.
                                </span>
                            </span>
                        </label>
                    </div>

                    <div className="tenant-form-actions">
                        <button
                            type="button"
                            className="secondary"
                            onClick={() => navigate('/tenant/manage')}
                            disabled={saving}
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            className="primary"
                            disabled={saving}
                        >
                            {saving ? 'Saving...' : 'Save Changes'}
                        </button>
                    </div>
                </form>
                <div className="tenant-detail-section" style={{ marginTop: '32px' }}>
                    <h3>Subscription Settings</h3>
                    <div className="tenant-detail-grid">
                        <div className="tenant-detail-card">
                            <label>Subscription Start (IST)</label>
                            <input
                                className="tenant-subscription-input"
                                type="datetime-local"
                                name="start_date"
                                value={subscriptionForm.start_date}
                                onChange={handleSubscriptionChange}
                                disabled={subscriptionSaving}
                            />
                        </div>
                        <div className="tenant-detail-card">
                            <label>Subscription End (IST)</label>
                            <input
                                className="tenant-subscription-input"
                                type="datetime-local"
                                name="end_date"
                                value={subscriptionForm.end_date}
                                onChange={handleSubscriptionChange}
                                disabled={subscriptionSaving}
                            />
                        </div>
                        <div className="tenant-detail-card">
                            <label>Plan</label>
                            <input
                                className="tenant-subscription-input"
                                type="text"
                                name="plan"
                                value={subscriptionForm.plan}
                                onChange={handleSubscriptionChange}
                                disabled={subscriptionSaving}
                            />
                        </div>
                        <div className="tenant-detail-card">
                            <label>Billing Email</label>
                            <input
                                className="tenant-subscription-input"
                                type="email"
                                name="billing_email"
                                value={subscriptionForm.billing_email}
                                onChange={handleSubscriptionChange}
                                disabled={subscriptionSaving}
                            />
                        </div>
                    </div>
                    <div className="tenant-form-actions" style={{ justifyContent: 'flex-start' }}>
                        <button
                            type="button"
                            className="primary"
                            disabled={subscriptionSaving}
                            onClick={handleSubscriptionSave}
                        >
                            {subscriptionSaving ? 'Saving...' : 'Update Subscription'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

export default EditTenant;
