import { redirect } from 'next/navigation'

export default async function ProjectDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  redirect(/^[a-f0-9-]{36}$/i.test(id) ? `/control-center/projects/${id}` : '/projects')
}
