import { pageData } from '@/lib/server-api';
import { Applications, type Application } from './Applications';

export const metadata = { title: 'Заявки поставщиков' };

export default async function AdminApplicationsPage() {
  return <Applications initial={await pageData<Application[]>('/admin/applications')} />;
}
