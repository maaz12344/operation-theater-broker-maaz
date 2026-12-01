import { Routes } from '@angular/router';

export const routes: Routes = [
  { path: '', redirectTo: 'timeline', pathMatch: 'full' },
  {
    path: 'timeline',
    loadComponent: () =>
      import('./pages/timeline-page.component').then((m) => m.TimelinePageComponent),
  },
  {
    path: 'bookings',
    loadComponent: () =>
      import('./pages/bookings-page.component').then((m) => m.BookingsPageComponent),
  },
  {
    path: 'resources',
    loadComponent: () =>
      import('./pages/resources-page.component').then((m) => m.ResourcesPageComponent),
  },
  {
    path: 'audit',
    loadComponent: () =>
      import('./pages/audit-page.component').then((m) => m.AuditPageComponent),
  },
  { path: '**', redirectTo: 'timeline' },
];
