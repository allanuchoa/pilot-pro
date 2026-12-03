-- Dupla 3D Hibrida: tamanho medio de foto por drone e selo de validacao em campo.
-- Seguro para re-execucao. Nao cria nem altera policies do Registry global.

ALTER TABLE public.ppr_drone_profiles
  ADD COLUMN IF NOT EXISTS avg_photo_mb numeric(6,2);

CREATE TABLE IF NOT EXISTS public.ppr_drone_validations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  drone_key text NOT NULL,
  logic_version integer NOT NULL,
  validated_at timestamptz NOT NULL DEFAULT now(),
  note text,
  UNIQUE (user_id, drone_key, logic_version)
);

ALTER TABLE public.ppr_drone_validations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ppr_drone_validations_owner_access ON public.ppr_drone_validations;
CREATE POLICY ppr_drone_validations_owner_access
  ON public.ppr_drone_validations
  FOR ALL
  TO authenticated
  USING (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.user_applications ua
      JOIN public.applications a ON a.id = ua.application_id
      WHERE ua.user_id = auth.uid()
        AND a.slug = 'pilot-pro'
        AND a.is_active = true
    )
  )
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.user_applications ua
      JOIN public.applications a ON a.id = ua.application_id
      WHERE ua.user_id = auth.uid()
        AND a.slug = 'pilot-pro'
        AND a.is_active = true
    )
  );
