'use client';

import { Button } from '@/components/ui';
import { useSupplierLogout } from './Sidebar';

/** «Выйти» на страницах без меню кабинета */
export function LogoutButton() {
  const logout = useSupplierLogout();
  return (
    <Button type="button" variant="outline" onClick={() => void logout()}>
      Выйти
    </Button>
  );
}
